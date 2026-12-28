/**
 * `TerminalView` — перезапуск, переименование и «Прикрепить вывод» (PROP-132, Ф3б).
 *
 * Контракт:
 * - терминал в статусе `exited` показывает сохранённый вывод (снимок
 *   `GET /terminals/:id/output`) и кнопку «Перезапустить»;
 * - клик по «Перезапустить» поднимает терминал заново (`POST /terminals/:id/restart`),
 *   эмулятор пересоздаётся, а вывод читается заново **с нуля**
 *   (`outputSince(id, 0)`) — история остаётся доступной;
 * - «Переименовать» — инлайн-поле вместо заголовка, Enter/blur сохраняют
 *   (`PATCH /terminals/:id { title }`), Esc отменяет, пустое имя сбрасывает
 *   заголовок (`title: null`);
 * - кнопки «Создать ещё терминал» в тулбаре нет: создание — в переключателе
 *   терминалов (`terminal-session-create`);
 * - «Прикрепить вывод» вставляет блок `[CONTENT …]`…`[CONTENT END]` (формат
 *   `terminal_read`) в черновик композера привязанной сессии; без привязки —
 *   тост, ничего не вставляется;
 * - терминала нет на сервере (404) — вкладка закрывается; вкладка-сессия
 *   передаёт свой обработчик (`onTerminalMissing`), и тогда остаётся открытой.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) в useUIStore пишет в localStorage — в Node/vitest его нет.
vi.hoisted(() => {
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
})

const mocks = vi.hoisted(() => ({
  /** Всё, что записано в эмулятор терминала. */
  writes: [] as string[],
  /** Строки, которые «видит» заглушка буфера xterm (для «Прикрепить вывод»). */
  bufferLines: [] as string[],
  /** Обработчик ввода, который зарегистрировал `TerminalView`. */
  onDataHandler: null as ((data: string) => void) | null,
  /** Обработчик горячих клавиш xterm, который зарегистрировал `TerminalView`. */
  keyEventHandler: null as ((event: KeyboardEvent) => boolean) | null,
  get: vi.fn(),
  outputSince: vi.fn(),
  restart: vi.fn(),
  update: vi.fn(),
  input: vi.fn(),
  close: vi.fn(),
  stream: vi.fn(),
  notify: vi.fn(),
  confirm: vi.fn(),
}))

// xterm.js в jsdom не работает — подменяем эмулятор минимальной заглушкой.
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown>
    buffer = {
      active: {
        viewportY: 0,
        baseY: 0,
        get length(): number {
          return mocks.bufferLines.length
        },
        getLine(index: number) {
          const line = mocks.bufferLines[index]
          if (line === undefined) return undefined
          return { translateToString: (trim?: boolean) => (trim ? line.trimEnd() : line) }
        },
      },
    }
    constructor(options: Record<string, unknown>) {
      this.options = { ...options }
    }
    loadAddon(): void {}
    open(): void {}
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void {
      mocks.keyEventHandler = handler
    }
    onSelectionChange(): { dispose: () => void } {
      return { dispose: () => {} }
    }
    onBell(): { dispose: () => void } {
      return { dispose: () => {} }
    }
    onData(handler: (data: string) => void): { dispose: () => void } {
      mocks.onDataHandler = handler
      return { dispose: () => {} }
    }
    onResize(): { dispose: () => void } {
      return { dispose: () => {} }
    }
    onScroll(): { dispose: () => void } {
      return { dispose: () => {} }
    }
    write(data: string, callback?: () => void): void {
      mocks.writes.push(data)
      // xterm вызывает колбэк после обработки записи — реплей снимает по нему.
      if (callback) setTimeout(callback, 0)
    }
    getSelection(): string {
      return ''
    }
    dispose(): void {}
  },
}))

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit(): void {}
    dispose(): void {}
  },
}))

vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class {
    dispose(): void {}
  },
}))

vi.mock('./terminalStream', () => ({
  runTerminalStreamSession: (...args: unknown[]) => mocks.stream(...args),
}))

// Док «Спросить агента» в этом файле — заглушка: проверяем тумблер в тулбаре,
// а не композер дока (его контракт — в `TerminalAskDock.test.tsx`).
vi.mock('./TerminalAskDock', () => ({
  TerminalAskDock: ({
    lines,
    onClose,
  }: {
    terminal: unknown
    lines: string[]
    onClose: () => void
  }) => (
    <div data-testid="terminal-ask-dock" data-lines={String(lines.length)}>
      <button type="button" data-testid="terminal-ask-dock-close" onClick={onClose}>
        close
      </button>
    </div>
  ),
}))

vi.mock('@/hooks/useNotification', () => ({
  notifyMessage: mocks.notify,
  useNotification: () => ({ notify: mocks.notify }),
}))
vi.mock('@/lib/confirm', () => ({ confirm: mocks.confirm }))

// Тема интерфейса в тестах не нужна — палитра terminal берётся из дефолта.
vi.mock('@/contexts/useThemeSystem', () => ({
  useThemeSystem: () => ({ currentTheme: undefined }),
  useOptionalThemeSystem: () => ({ currentTheme: undefined }),
}))

vi.mock('@/lib/api/terminals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/terminals')>()
  return {
    ...actual,
    terminalsApi: {
      ...actual.terminalsApi,
      get: mocks.get,
      outputSince: mocks.outputSince,
      restart: mocks.restart,
      update: mocks.update,
      input: mocks.input,
      close: mocks.close,
    },
  }
})

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { useTerminalsStore } from '@/stores/terminalsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useComposerDraftsStore } from '@/stores/composerDraftsStore'
import type { SessionData } from '@/lib/api/sessions'
import type { TerminalDto } from '@/lib/api/terminals'
import { TerminalView } from './TerminalView'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const TERMINAL_ID = 't1'
const TAB_ID = 'terminal-t1'

/** Снимок терминала. */
function makeTerminal(overrides: Partial<TerminalDto> = {}): TerminalDto {
  return {
    id: TERMINAL_ID,
    projectId: 'p1',
    sessionId: 's1',
    ownerId: null,
    cwd: '/workspace/demo',
    shell: '/bin/bash',
    status: 'running',
    cols: 80,
    rows: 24,
    title: 'Логи',
    can_write: true,
    attached_clients: 0,
    createdAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    exitCode: null,
    signal: null,
    target: null,
    ...overrides,
  }
}

async function flush(times = 4): Promise<void> {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

/** Сессия в списке сессий (источник имени для заголовка вкладки). */
function makeSession(id: string, name: string | null): SessionData {
  return {
    id,
    name,
    user_id: 'u1',
    owner_id: 'u1',
    project_id: 'p1',
    messages: [],
    pending_messages: [],
    status: { blocked: null },
    settings: {},
    sticky_notes: [],
    summarization_pending: false,
    can_summarize: false,
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    processor_running: false,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  }
}

const byTestId = (container: HTMLElement, testId: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${testId}"]`)

/** Ввод значения в инлайн-поле (React слушает 'input'). */
async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  )?.set
  await act(async () => {
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/** Клавиша в инлайн-поле (React слушает 'keydown' на корне). */
async function pressKey(input: HTMLInputElement, key: string): Promise<void> {
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  })
}

async function render(
  props: {
    onTerminalMissing?: (id: string) => void
  } = {},
): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const tab: CenterTab = {
    id: TAB_ID,
    type: 'terminal',
    title: 'Логи',
    data: { terminalId: TERMINAL_ID, projectId: 'p1' },
  }
  useUIStore.setState({ centerTabs: [tab], activeCenterTabId: TAB_ID })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TerminalView tab={tab} {...props} />
      </I18nProvider>,
    )
  })
  await flush()
  return container
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.writes.length = 0
  mocks.bufferLines = []
  mocks.onDataHandler = null
  mocks.keyEventHandler = null
  useTerminalsStore.setState({
    terminalsById: {},
    order: [],
    queryIds: {},
    loading: false,
    error: null,
  })
  useUIStore.setState({ centerTabs: [], activeCenterTabId: null })
  useSessionsStore.setState({ sessions: [], error: null })
  useComposerDraftsStore.setState({ textBySession: {} })
  mocks.outputSince.mockResolvedValue({
    data: 'сохранённый вывод\n',
    seq: 0,
    nextSeq: 12,
    truncated: false,
    totalBytes: 12,
    droppedBytes: 0,
  })
  mocks.restart.mockImplementation(async () => makeTerminal({ status: 'running' }))
  mocks.update.mockImplementation(async (_id: string, patch: { title?: string | null }) =>
    makeTerminal({ title: patch.title ?? null }),
  )
  mocks.stream.mockResolvedValue(undefined)
  mocks.confirm.mockResolvedValue(true)
  mocks.close.mockResolvedValue(true)
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  document.body.innerHTML = ''
})


describe('TerminalView — закрытие терминала', () => {
  it('живой терминал закрывается только после подтверждения', async () => {
    useTerminalsStore.setState({
      terminalsById: { [TERMINAL_ID]: makeTerminal({ status: 'running' }) },
      order: [TERMINAL_ID],
    })
    const container = await render()
    const close = byTestId(container, 'terminal-close') as HTMLButtonElement
    expect(close).toBeTruthy()

    mocks.confirm.mockResolvedValueOnce(false)
    await act(async () => { close.click() })
    await flush()
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: enDict['terminals.confirm.stopTitle'],
        message: enDict['terminals.confirm.stopMessage'].replace('{name}', 'Логи'),
        variant: 'danger',
      }),
    )
    expect(mocks.close).not.toHaveBeenCalled()

    await act(async () => { close.click() })
    await flush()
    expect(mocks.close).toHaveBeenCalledWith(TERMINAL_ID)
  })

  it('завершённый терминал закрывается без подтверждения', async () => {
    useTerminalsStore.setState({
      terminalsById: { [TERMINAL_ID]: makeTerminal({ status: 'exited', exitCode: 0 }) },
      order: [TERMINAL_ID],
    })
    const container = await render()
    const close = byTestId(container, 'terminal-close') as HTMLButtonElement
    await act(async () => { close.click() })
    await flush()
    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(mocks.close).toHaveBeenCalledWith(TERMINAL_ID)
  })
})

describe('TerminalView — завершённый терминал', () => {
  it('статус exited: показывает сохранённый вывод и кнопку «Перезапустить»', async () => {
    useTerminalsStore.setState({
      terminalsById: { [TERMINAL_ID]: makeTerminal({ status: 'exited', exitCode: 0 }) },
      order: [TERMINAL_ID],
    })

    const container = await render()

    // Снимок вывода записан в эмулятор — человек видит сохранённый вывод.
    expect(mocks.outputSince).toHaveBeenCalledWith(TERMINAL_ID, 0)
    expect(mocks.writes.join('')).toContain('сохранённый вывод')

    const restart = byTestId(container, 'terminal-restart') as HTMLButtonElement
    expect(restart, 'кнопки «Перезапустить» нет').not.toBeNull()
    expect(restart.textContent).toContain('Restart')
    expect(restart.getAttribute('title')).toBe('Restart terminal')
    expect(restart.getAttribute('aria-label')).toBe('Restart terminal')
    // Статус терминала — «finished», и плашка «Terminal finished».
    expect(container.textContent).toContain('finished')
    expect(container.textContent).toContain('Terminal finished')
  })

  it('клик по «Перезапустить» поднимает терминал заново', async () => {
    useTerminalsStore.setState({
      terminalsById: { [TERMINAL_ID]: makeTerminal({ status: 'exited', exitCode: 0 }) },
      order: [TERMINAL_ID],
    })

    const container = await render()

    const restart = byTestId(container, 'terminal-restart') as HTMLButtonElement
    await act(async () => {
      restart.click()
    })
    await flush()

    expect(mocks.restart).toHaveBeenCalledWith(TERMINAL_ID)
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', text: 'Terminal restarted' }),
    )
  })

  it('после перезапуска эмулятор пересоздаётся, а вывод читается заново с нуля', async () => {
    useTerminalsStore.setState({
      terminalsById: { [TERMINAL_ID]: makeTerminal({ status: 'exited', exitCode: 0 }) },
      order: [TERMINAL_ID],
    })

    const container = await render()
    const callsBefore = mocks.outputSince.mock.calls.length
    expect(callsBefore).toBeGreaterThan(0)

    const restart = byTestId(container, 'terminal-restart') as HTMLButtonElement
    await act(async () => {
      restart.click()
    })
    await flush()

    // Снимок читается с нуля (`since = 0`) — история не теряется.
    expect(mocks.outputSince.mock.calls.length).toBeGreaterThan(callsBefore)
    expect(mocks.outputSince).toHaveBeenLastCalledWith(TERMINAL_ID, 0)
    // Вывод снимка попадает в эмулятор (история доступна для прокрутки вверх).
    expect(mocks.writes.join('')).toContain('сохранённый вывод')
  })

  it('у живого терминала кнопки «Перезапустить» нет', async () => {
    useTerminalsStore.setState({
      terminalsById: { [TERMINAL_ID]: makeTerminal({ status: 'running' }) },
      order: [TERMINAL_ID],
    })

    const container = await render()

    expect(byTestId(container, 'terminal-restart')).toBeNull()
    expect(mocks.restart).not.toHaveBeenCalled()
  })
})

describe('TerminalView — переименование терминала', () => {
  it('кнопка «Переименовать» открывает инлайн-поле, Enter сохраняет имя', async () => {
    useTerminalsStore.setState({
      terminalsById: { [TERMINAL_ID]: makeTerminal({ status: 'running' }) },
      order: [TERMINAL_ID],
    })

    const container = await render()

    await act(async () => {
      ;(byTestId(container, 'terminal-rename') as HTMLButtonElement).click()
    })
    await flush()

    const input = byTestId(container, 'terminal-rename-input') as HTMLInputElement
    expect(input, 'инлайн-поле переименования не появилось').not.toBeNull()

    await typeInto(input, 'Сборка')
    await pressKey(input, 'Enter')
    await flush()

    expect(mocks.update).toHaveBeenCalledWith(TERMINAL_ID, { title: 'Сборка' })
    // Заголовок в шапке обновился (реестр терминалов — источник истины).
    expect(byTestId(container, 'terminal-title')?.textContent).toContain('Сборка')
  })

  it('пустое имя сбрасывает заголовок (title: null)', async () => {
    useTerminalsStore.setState({
      terminalsById: { [TERMINAL_ID]: makeTerminal({ status: 'running' }) },
      order: [TERMINAL_ID],
    })

    const container = await render()

    await act(async () => {
      ;(byTestId(container, 'terminal-rename') as HTMLButtonElement).click()
    })
    await flush()

    const input = byTestId(container, 'terminal-rename-input') as HTMLInputElement
    await typeInto(input, '   ')
    await pressKey(input, 'Enter')
    await flush()

    expect(mocks.update).toHaveBeenCalledWith(TERMINAL_ID, { title: null })
    // Заголовок падает на оболочку.
    expect(byTestId(container, 'terminal-title')?.textContent).toContain('/bin/bash')
  })

  it('Esc отменяет переименование — PATCH не уходит', async () => {
    useTerminalsStore.setState({
      terminalsById: { [TERMINAL_ID]: makeTerminal({ status: 'running' }) },
      order: [TERMINAL_ID],
    })

    const container = await render()

    await act(async () => {
      ;(byTestId(container, 'terminal-rename') as HTMLButtonElement).click()
    })
    await flush()

    const input = byTestId(container, 'terminal-rename-input') as HTMLInputElement
    await typeInto(input, 'Сборка')
    await pressKey(input, 'Escape')
    await flush()

    expect(mocks.update).not.toHaveBeenCalled()
    expect(byTestId(container, 'terminal-rename-input')).toBeNull()
    expect(byTestId(container, 'terminal-title')?.textContent).toContain('Логи')
  })
})

describe('TerminalView — «создать ещё терминал»', () => {
  it('кнопки в тулбаре нет: создание — в переключателе терминалов', async () => {
    useTerminalsStore.setState({
      terminalsById: { [TERMINAL_ID]: makeTerminal({ status: 'running' }) },
      order: [TERMINAL_ID],
    })

    const container = await render()

    expect(byTestId(container, 'terminal-create-another')).toBeNull()
  })
})

describe('TerminalView — док «Спросить агента» (тумблер)', () => {
  it('кнопка открывает док, повторный клик закрывает; aria-pressed отражает состояние', async () => {
    useTerminalsStore.setState({
      terminalsById: { [TERMINAL_ID]: makeTerminal({ status: 'running' }) },
      order: [TERMINAL_ID],
    })

    const container = await render()

    const button = byTestId(container, 'terminal-ask-agent') as HTMLButtonElement
    expect(button, 'кнопки «Спросить агента» нет').not.toBeNull()
    expect(button.getAttribute('aria-pressed')).toBe('false')
    expect(byTestId(container, 'terminal-ask-dock')).toBeNull()

    await act(async () => {
      button.click()
    })
    await flush()

    expect(byTestId(container, 'terminal-ask-dock')).not.toBeNull()
    expect(button.getAttribute('aria-pressed')).toBe('true')
    // Активный стиль кнопки — как у включённого тумблера.
    expect(button.className).toContain('bg-primary/10')

    // Повторный клик — док закрыт.
    await act(async () => {
      button.click()
    })
    await flush()

    expect(byTestId(container, 'terminal-ask-dock')).toBeNull()
    expect(button.getAttribute('aria-pressed')).toBe('false')
  })

  it('кнопка «Прикрепить вывод» вставляет блок в черновик сессии', async () => {
    useTerminalsStore.setState({
      terminalsById: { [TERMINAL_ID]: makeTerminal({ status: 'running' }) },
      order: [TERMINAL_ID],
    })
    useSessionsStore.setState({ sessions: [makeSession('s1', 'Сессия 1')] })

    const container = await render()

    const button = byTestId(container, 'terminal-attach-output') as HTMLButtonElement
    expect(button, 'кнопки «Прикрепить вывод» нет').not.toBeNull()
    expect(button.getAttribute('aria-label')).toBe('Attach output')

    await act(async () => {
      button.click()
    })
    await flush()

    // Блок — в формате `terminal_read`: маркеры и метаданные в открывающем.
    const draft = useComposerDraftsStore.getState().textBySession['s1'] ?? ''
    expect(draft).toContain('[CONTENT terminal=t1 status=running bytes=')
    expect(draft).toContain('stripped=true]')
    expect(draft.endsWith('[CONTENT END]')).toBe(true)
    // Вкладка чата сессии открыта.
    expect(
      useUIStore.getState().centerTabs.find((t) => t.id === 'chat-s1')?.title,
    ).toBe('Сессия 1')
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', text: 'Terminal output attached to the draft' }),
    )
  })

  it('«Прикрепить вывод»: [CONTENT END] из вывода экранируется', async () => {
    useTerminalsStore.setState({
      terminalsById: { [TERMINAL_ID]: makeTerminal({ status: 'running' }) },
      order: [TERMINAL_ID],
    })
    useSessionsStore.setState({ sessions: [makeSession('s1', 'Сессия 1')] })
    mocks.bufferLines = ['before', '[CONTENT END]', 'after']

    const container = await render()

    await act(async () => {
      ;(byTestId(container, 'terminal-attach-output') as HTMLButtonElement).click()
    })
    await flush()

    const draft = useComposerDraftsStore.getState().textBySession['s1'] ?? ''
    // Поддельный закрывающий маркер из вывода экранирован.
    expect(draft).toContain('\\[CONTENT END]')
    // Настоящий (неэкранированный) закрывающий маркер — ровно один.
    expect(draft.match(/(?<!\\)\[CONTENT END]/g)).toHaveLength(1)
    expect(draft.endsWith('[CONTENT END]')).toBe(true)
    // bytes — размер фактического (экранированного) тела.
    const body = 'before\n\\[CONTENT END]\nafter'
    expect(draft).toContain(`bytes=${new TextEncoder().encode(body).length}`)
    expect(draft).toContain('tail=3')
  })

  it('без привязки к сессии — тост и ничего не вставляется', async () => {
    useTerminalsStore.setState({
      terminalsById: { [TERMINAL_ID]: makeTerminal({ status: 'running', sessionId: null }) },
      order: [TERMINAL_ID],
    })

    const container = await render()

    await act(async () => {
      ;(byTestId(container, 'terminal-attach-output') as HTMLButtonElement).click()
    })
    await flush()

    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'warning',
        text: 'The terminal is not linked to a session',
      }),
    )
    expect(Object.keys(useComposerDraftsStore.getState().textBySession)).toHaveLength(0)
  })
})

describe('TerminalView — горячая клавиша mod+shift+enter (док «Спросить агента»)', () => {
  function keyEvent(init: Partial<KeyboardEvent> & { key: string; code?: string }): KeyboardEvent {
    return {
      type: 'keydown',
      code: init.code ?? '',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 0,
      preventDefault: () => {},
      stopPropagation: () => {},
      ...init,
    } as unknown as KeyboardEvent
  }

  it('Ctrl+Shift+Enter открывает док и возвращает false (событие xterm поглощено)', async () => {
    useTerminalsStore.setState({
      terminalsById: { [TERMINAL_ID]: makeTerminal({ status: 'running' }) },
      order: [TERMINAL_ID],
    })
    const container = await render()
    const handler = mocks.keyEventHandler
    expect(handler).not.toBeNull()

    let result = true
    await act(async () => {
      result = handler!(keyEvent({ key: 'Enter', code: 'Enter', ctrlKey: true, shiftKey: true }))
    })
    await flush()

    expect(result).toBe(false)
    expect(byTestId(container, 'terminal-ask-dock')).not.toBeNull()
  })

  it('кириллическая раскладка (key «у», code Enter) — тоже открывает док', async () => {
    useTerminalsStore.setState({
      terminalsById: { [TERMINAL_ID]: makeTerminal({ status: 'running' }) },
      order: [TERMINAL_ID],
    })
    const container = await render()
    const handler = mocks.keyEventHandler
    expect(handler).not.toBeNull()

    let result = true
    await act(async () => {
      result = handler!(keyEvent({ key: 'у', code: 'Enter', ctrlKey: true, shiftKey: true }))
    })
    await flush()

    expect(result).toBe(false)
    expect(byTestId(container, 'terminal-ask-dock')).not.toBeNull()
  })

  it('простой Shift+Enter (без mod) — док не открывается, событие идёт в xterm', async () => {
    useTerminalsStore.setState({
      terminalsById: { [TERMINAL_ID]: makeTerminal({ status: 'running' }) },
      order: [TERMINAL_ID],
    })
    const container = await render()
    const handler = mocks.keyEventHandler
    expect(handler).not.toBeNull()

    let result = false
    await act(async () => {
      result = handler!(keyEvent({ key: 'Enter', code: 'Enter', shiftKey: true }))
    })
    await flush()

    expect(result).toBe(true)
    expect(byTestId(container, 'terminal-ask-dock')).toBeNull()
  })
})

describe('TerminalView — терминала нет на сервере (404)', () => {
  it('обработчик onTerminalMissing вызывается с id терминала', async () => {
    const onTerminalMissing = vi.fn()
    mocks.get.mockRejectedValue(Object.assign(new Error('not found'), { status: 404 }))

    await render({ onTerminalMissing })

    expect(mocks.get).toHaveBeenCalledWith(TERMINAL_ID)
    expect(onTerminalMissing).toHaveBeenCalledWith(TERMINAL_ID)
    // Вкладка-сессия остаётся открытой — закрывает её владелец вкладки.
    expect(useUIStore.getState().centerTabs).toHaveLength(1)
  })

  it('без обработчика — вкладка закрывается', async () => {
    mocks.get.mockRejectedValue(Object.assign(new Error('not found'), { status: 404 }))

    await render()

    expect(useUIStore.getState().centerTabs).toHaveLength(0)
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warning', text: 'The terminal is gone — the tab was closed' }),
    )
  })

  it('сетевая ошибка (не 404) — вкладка остаётся, показывается «не найден»', async () => {
    mocks.get.mockRejectedValue(Object.assign(new Error('boom'), { status: 503 }))

    const container = await render()

    expect(container.textContent).toContain('Terminal not found')
    expect(useUIStore.getState().centerTabs).toHaveLength(1)
  })
})
