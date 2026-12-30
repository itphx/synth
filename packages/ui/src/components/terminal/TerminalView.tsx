/**
 * Вкладка терминала (PROP-132, Ф3б).
 *
 * Эмулятор xterm.js поверх PTY, живущего на точке исполнения. Клиент держит
 * только раскладку: метаданные терминала — из стора, **вывод — отдельным
 * HTTP-потоком NDJSON** (`GET /api/v2/terminals/:id/stream`), ввод — HTTP.
 *
 * Порядок инициализации (важно для корректной картинки):
 * 1. терминал создаётся на **исходных** cols/rows сервера;
 * 2. снимок вывода `GET /terminals/:id/output?since=0` — на исходном размере,
 *    чтобы переносы строк совпали с серверными; курсор снимка (`next_seq`)
 *    уходит в поток, поэтому вывод не двоится;
 *    из снимка вычищаются **запросы** эмулятора (`stripEmulatorQueries`), а
 *    ответы xterm на исторические запросы отбрасываются флагом `replaying`:
 *    иначе они уходят в PTY и tmux (например, по SSH) печатает их как текст
 *    (`1;2c0;276;0c` — ответы DA1/DA2);
 * 3. `fit()` подгоняет терминал под вьюпорт и шлёт `POST /resize`;
 * 4. поток `GET /terminals/:id/stream?since=<курсор>` — live-вывод; при обрыве
 *    сессия делает один повтор с курсора последнего кадра
 *    (`components/terminal/terminalStream.ts`).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { useI18n } from '@/lib/i18n'
import { confirm } from '@/lib/confirm'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { useTerminalsStore } from '@/stores/terminalsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { terminalsApi, terminalApiErrorStatus } from '@/lib/api/terminals'
import { cn } from '@/lib/utils'
import { resolveTerminalTheme } from '@/lib/theme/terminal'
import { useThemeSystem } from '@/contexts/useThemeSystem'
import { matchShortcut } from '@/lib/shortcuts'
import { preloadTerminalFont } from '@/lib/terminalFonts'
import { terminalFontStack } from '@/lib/terminalPreferences'
import { useNotification } from '@/hooks/useNotification'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import {
  readTerminalBufferLines,
  tailLines,
  buildTerminalReadBlock,
  TERMINAL_CONTEXT_LINES,
} from '@/lib/terminalContext'
import { syncTerminalTabTitle } from '@/lib/terminalTabs'
import { useComposerDraftsStore } from '@/stores/composerDraftsStore'
import { scrollShadowState, type TerminalScrollShadow } from '@/lib/terminalScroll'
import { TerminalQuickKeys } from './TerminalQuickKeys'
import { TerminalAskDock } from './TerminalAskDock'
import {
  runTerminalStreamSession,
  type TerminalConnectionState,
} from './terminalStream'

/** Дебаунс пересчёта геометрии по `ResizeObserver`, мс. */
const FIT_DEBOUNCE_MS = 150
/** Дебаунс отправки `POST /resize`, мс. */
const RESIZE_DEBOUNCE_MS = 300
/** Окно батчинга ввода, мс. */
const INPUT_BATCH_MS = 30
/** Не чаще 20 кадров ввода в секунду (50 мс между запросами). */
const INPUT_MIN_INTERVAL_MS = 50
/** Кап одного запроса ввода, байт. */
const MAX_INPUT_BYTES = 16 * 1024
/**
 * Страховка на реплей снимка, мс: колбэк `term.write` может не прийти
 * (эмулятор уничтожен, ошибка записи) — поток вывода не должен залипнуть.
 */
const REPLAY_SETTLE_TIMEOUT_MS = 5_000

/**
 * CSI-запросы эмулятора, **не рисующие экран**: DA1/DA2/DA3 (`ESC[c`,
 * `ESC[>c`, `ESC[=c`), статус/позиция курсора (`ESC[5n`, `ESC[6n`),
 * версия терминала (`ESC[>q`). Режимы (`ESC[2J`, `ESC[?1049h`) не трогаются.
 */
// eslint-disable-next-line no-control-regex -- `\x1b` — это ESC терминала, а не «мусорный» символ.
const CSI_EMULATOR_QUERY = /\x1b\[(?:0?c|>0?c|=c|[56]n|>0?q)/g

/**
 * OSC-запросы цвета: `ESC]10;?…`, `ESC]11;?…` (foreground/background),
 * `ESC]4;<n>;?…` (палитра). Терминатор — BEL или ST (`ESC\`).
 */
// eslint-disable-next-line no-control-regex -- `\x1b`/`\x07` — ESC и BEL терминала.
const OSC_EMULATOR_QUERY = /\x1b\](?:1[01];\?|4;\d+;\?)[^\x07\x1b]*(?:\x07|\x1b\\)/g

/**
 * Вычистить из снимка вывода **запросы** эмулятора, не влияющие на картинку.
 *
 * Зачем: при монтировании вкладки снимок истории пишется в новый xterm.js,
 * и эмулятор честно отвечает на исторические запросы (`ESC[?1;2c` — DA1,
 * `ESC[>0;276;0c` — DA2, OSC-цвет и т.п.). Ответы уходят через `term.onData`
 * в PTY, а программа (tmux по SSH) их уже не ждёт и печатает как текст
 * (`1;2c0;276;0c`). Сами запросы экран не рисуют, поэтому их удаление
 * картинку не меняет, а триггер убирает. Вторая линия защиты — флаг
 * `replaying` в эффекте ниже (гасит ответы на запросы из живой ленты).
 */
export function stripEmulatorQueries(text: string): string {
  if (!text) return text
  return text.replace(CSI_EMULATOR_QUERY, '').replace(OSC_EMULATOR_QUERY, '')
}

export interface TerminalViewProps {
  tab: CenterTab
  /**
   * Терминала нет на сервере (`GET /terminals/:id` → 404).
   *
   * По умолчанию вкладка закрывается (терминал не переживает рестарт ядра).
   * Вкладка-сессия передаёт свой обработчик: там пропавший терминал — лишь
   * один из нескольких, вкладка остаётся.
   */
  onTerminalMissing?: (terminalId: string) => void
}

/** Статус терминала → ключ i18n. */
function statusKey(status: string): string {
  switch (status) {
    case 'starting':
      return 'terminal.status.starting'
    case 'running':
      return 'terminal.status.running'
    case 'exited':
      return 'terminal.status.exited'
    default:
      return 'terminal.status.closed'
  }
}

export function TerminalView({ tab, onTerminalMissing }: TerminalViewProps) {
  const { t } = useI18n()
  const { notify } = useNotification()
  const terminalId = tab.data.terminalId ?? ''
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const [missing, setMissing] = useState(false)
  const [connection, setConnection] = useState<TerminalConnectionState>('live')
  const [truncated, setTruncated] = useState(false)
  const [streamExit, setStreamExit] = useState<{ exitCode?: number; signal?: string } | null>(
    null,
  )
  /**
   * Док «Спросить агента» (null — док закрыт).
   *
   * Кнопка в тулбаре — **тумблер**: повторный клик закрывает док.
   */
  const [dock, setDock] = useState<{ lines: string[] } | null>(null)
  /**
   * Затенение краёв — **два независимых** признака (как `handleScroll` в чате):
   * `hasTop` — сверху есть контент, `hasBottom` — снизу есть контент. Изначально
   * оба false: пустой терминал не показывает затенение ни с одной стороны.
   */
  const [shadow, setShadow] = useState<TerminalScrollShadow>({ hasTop: false, hasBottom: false })
  /** Перезапуск терминала: новое подключение к потоку вывода. */
  const [restartNonce, setRestartNonce] = useState(0)
  const [restarting, setRestarting] = useState(false)
  /** Инлайн-переименование терминала (true — вместо заголовка поле ввода). */
  const [renaming, setRenaming] = useState(false)
  /** Черновик нового имени терминала. */
  const [renameValue, setRenameValue] = useState('')
  /**
   * Переименование уже зафиксировано (Enter/blur) — повторный `blur` после
   * Enter шлёт второй PATCH, поэтому фиксируем факт.
   */
  const renameSettledRef = useRef(false)

  const terminal = useTerminalsStore((s) => (terminalId ? s.terminalsById[terminalId] : undefined))
  const loadTerminals = useTerminalsStore((s) => s.load)
  const closeTerminal = useTerminalsStore((s) => s.close)
  const renameTerminal = useTerminalsStore((s) => s.rename)
  const preferences = useUIStore((s) => s.terminalPreferences)
  const { currentTheme } = useThemeSystem()

  // Имена сессий — для переходов «терминал → сессия» и подписи привязки.
  const sessions = useSessionsStore((s) => s.sessions)
  const sessionNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const session of sessions) map.set(session.id, session.name || session.id)
    return map
  }, [sessions])

  /**
   * Заголовок вкладки = имя сессии (в том числе после переименования).
   *
   * Список сессий в сторе обновляется по `session.updated` — эффект видит
   * новое имя и переименовывает **свою** вкладку. Терминал без сессии
   * заголовок не трогает.
   */
  const terminalSessionId = terminal?.sessionId ?? null
  useEffect(() => {
    syncTerminalTabTitle(tab.id, terminalSessionId)
  }, [tab.id, terminalSessionId, sessions])

  const palette = useMemo(
    () => resolveTerminalTheme(preferences.theme, currentTheme),
    [preferences.theme, currentTheme],
  )

  // Актуальные значения настроек/палитры — через ref: эффект создания
  // терминала не должен пересоздавать xterm при смене оформления (палитра
  // применяется отдельно, через `term.options.theme`).
  const preferencesRef = useRef(preferences)
  preferencesRef.current = preferences
  const paletteRef = useRef(palette)
  paletteRef.current = palette

  // Право ввода меняется редко — держим его в ref, чтобы ввод не зависел от
  // пересоздания xterm.
  const canWriteRef = useRef(terminal?.can_write === true)
  canWriteRef.current = terminal?.can_write === true

  // Открытие несуществующего терминала: пробуем перечитать его с сервера,
  // иначе — «завершён» (терминал мог пережить перезапуск ядра).
  useEffect(() => {
    if (!terminalId || terminal) return
    let cancelled = false
    void (async () => {
      try {
        const fresh = await terminalsApi.get(terminalId)
        if (cancelled) return
        if (!fresh?.id) {
          setMissing(true)
          return
        }
        useTerminalsStore.setState((state) => ({
          terminalsById: { ...state.terminalsById, [fresh.id]: fresh },
          order: state.order.includes(fresh.id) ? state.order : [fresh.id, ...state.order],
        }))
      } catch (err) {
        if (cancelled) return
        // 404 — терминала на сервере нет (не пережил рестарт ядра, либо
        // авто-восстановление выключено): вкладку закрываем.
        if (terminalApiErrorStatus(err) === 404) {
          notify({
            text: t('terminal.missing.closed'),
            type: 'warning',
            category: 'system',
          })
          if (onTerminalMissing) {
            onTerminalMissing(terminalId)
          } else {
            useUIStore.getState().closeTab(tab.id)
          }
          return
        }
        setMissing(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [terminalId, terminal, notify, onTerminalMissing, t, tab.id])

  // Создание xterm, снимок вывода, HTTP-поток вывода.
  useEffect(() => {
    if (!terminalId || !containerRef.current) return
    if (!terminal) return

    let disposed = false
    // Поток живёт, пока открыта вкладка: смена терминала/размонтирование
    // гасят его через abort.
    const controller = new AbortController()
    let resizeTimer: ReturnType<typeof setTimeout> | undefined
    let inputTimer: ReturnType<typeof setTimeout> | undefined
    let inputBuffer = ''
    let lastInputAt = 0
    let lastResize: { cols: number; rows: number } | null = null
    let observer: ResizeObserver | null = null
    let fitTimer: ReturnType<typeof setTimeout> | undefined
    // Курсор последнего принятого кадра — с него продолжаем после обрыва.
    let lastSeq = 0
    /**
     * Идёт запись снимка в эмулятор. Пока `true`, `onData` отбрасывает данные:
     * это ответы xterm на запросы из истории (DA1/DA2, OSC-цвет), а не ввод
     * человека — в PTY они попадать не должны (tmux напечатал бы их текстом).
     */
    let replaying = true

    const prefs = preferencesRef.current
    const palette = paletteRef.current

    const term = new Terminal({
      cols: terminal.cols || 80,
      rows: terminal.rows || 24,
      fontFamily: terminalFontStack(prefs.fontFamily),
      fontSize: prefs.fontSize,
      lineHeight: prefs.lineHeight,
      letterSpacing: prefs.letterSpacing,
      scrollback: prefs.scrollback,
      cursorStyle: prefs.cursorStyle,
      cursorBlink: prefs.cursorBlink,
      // xterm 6: опция инвертирована — `false` = bracketed paste включён.
      ignoreBracketedPasteMode: false,
      convertEol: false,
      allowProposedApi: false,
      theme: {
        background: palette.background,
        foreground: palette.foreground,
        cursor: palette.cursor,
        cursorAccent: palette.cursorAccent,
        selectionBackground: palette.selectionBackground,
        black: palette.black,
        red: palette.red,
        green: palette.green,
        yellow: palette.yellow,
        blue: palette.blue,
        magenta: palette.magenta,
        cyan: palette.cyan,
        white: palette.white,
        brightBlack: palette.brightBlack,
        brightRed: palette.brightRed,
        brightGreen: palette.brightGreen,
        brightYellow: palette.brightYellow,
        brightBlue: palette.brightBlue,
        brightMagenta: palette.brightMagenta,
        brightCyan: palette.brightCyan,
        brightWhite: palette.brightWhite,
      },
    })

    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.loadAddon(new WebLinksAddon())

    // Только просмотр: ввод запрещён на клиенте (право — на сервере).
    if (!canWriteRef.current) {
      term.options.disableStdin = true
    }

    term.open(containerRef.current)
    termRef.current = term
    fitRef.current = fitAddon

    /**
     * Затенение краёв — по положению вьюпорта в буфере xterm.
     *
     * Обновляется на прокрутке, после подгонки (`fit`) и после записи снимка:
     * иначе затенение осталось бы от прежней геометрии.
     */
    const updateScrollShadow = () => {
      const buffer = term.buffer.active
      const next = scrollShadowState(buffer.viewportY, buffer.baseY)
      setShadow((prev) =>
        prev.hasTop === next.hasTop && prev.hasBottom === next.hasBottom ? prev : next,
      )
    }

    // `mod+shift+enter` — док «Спросить агента» (Ф4б; PROP-167 — общий matcher).
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true
      if (!matchShortcut(event as unknown as KeyboardEvent, 'mod+shift+enter')) return true
      setDock({ lines: collectContextLinesRef.current() })
      return false
    })

    // Копирование по выделению (как в терминалах редакторов).
    term.onSelectionChange(() => {
      const selection = term.getSelection()
      if (!selection) return
      try {
        void navigator.clipboard?.writeText(selection)
      } catch {
        // Буфер обмена недоступен — копирование не критично.
      }
    })

    // Звонок терминала: настройка «звонок» включает звук (иначе — тишина).
    term.onBell(() => {
      if (!preferencesRef.current.bell) return
      try {
        void navigator.vibrate?.(50)
      } catch {
        // Вибрация недоступна — не критично.
      }
    })

    // Ввод: батчинг 30 мс, не чаще 20 кадров/с, кап 16 КиБ на запрос.
    const flushInput = () => {
      inputTimer = undefined
      if (!inputBuffer) return
      const wait = Math.max(0, INPUT_MIN_INTERVAL_MS - (Date.now() - lastInputAt))
      if (wait > 0) {
        inputTimer = setTimeout(flushInput, wait)
        return
      }
      const chunk = inputBuffer.slice(0, MAX_INPUT_BYTES)
      inputBuffer = inputBuffer.slice(MAX_INPUT_BYTES)
      lastInputAt = Date.now()
      if (inputBuffer) {
        inputTimer = setTimeout(flushInput, INPUT_BATCH_MS)
      }
      void useTerminalsStore.getState().sendInput(terminalId, chunk)
    }

    term.onData((data) => {
      if (!canWriteRef.current) return
      // Реплей снимка: ответы эмулятора на исторические запросы отбрасываем
      // (см. `replaying`). Живой поток и ввод человека идут как раньше.
      if (replaying) return
      inputBuffer += data
      if (inputTimer === undefined) {
        inputTimer = setTimeout(flushInput, INPUT_BATCH_MS)
      }
    })

    // Геометрия: `POST /resize` с дебаунсом 300 мс.
    term.onResize(({ cols, rows }) => {
      if (lastResize && lastResize.cols === cols && lastResize.rows === rows) return
      lastResize = { cols, rows }
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => {
        void useTerminalsStore.getState().resize(terminalId, cols, rows)
      }, RESIZE_DEBOUNCE_MS)
    })

    // Подгонка под вьюпорт: `ResizeObserver` + дебаунс 150 мс.
    const container = containerRef.current
    if (container && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        if (fitTimer) clearTimeout(fitTimer)
        fitTimer = setTimeout(() => {
          try {
            fitAddon.fit()
          } catch {
            // Контейнер мог схлопнуться — следующая подгонка пройдёт.
          }
          // Геометрия изменилась — затенение пересчитываем.
          updateScrollShadow()
        }, FIT_DEBOUNCE_MS)
      })
      observer.observe(container)
    }

    // Предзагрузка символьного шрифта — до первой отрисовки глифов.
    void preloadTerminalFont()

    /**
     * Запись снимка в эмулятор с ожиданием колбэка xterm.
     *
     * Пока снимок не обработан, `replaying` включён (ответы на исторические
     * запросы отбрасываются); снимает его `finally` вокруг вызова — в том
     * числе если колбэк не пришёл (страховочный таймаут) или запись упала.
     */
    const writeSnapshot = (data: string): Promise<void> =>
      new Promise<void>((resolve) => {
        let settled = false
        const settle = () => {
          if (settled) return
          settled = true
          resolve()
        }
        // Страховка: колбэк может не прийти — не держим поток заложником.
        const safety = setTimeout(settle, REPLAY_SETTLE_TIMEOUT_MS)
        const finish = () => {
          clearTimeout(safety)
          settle()
        }
        try {
          term.write(data, finish)
        } catch {
          finish()
        }
      })

    // Снимок вывода → поток вывода (replay уже показан, поток даёт live).
    void (async () => {
      let cursor = 0
      try {
        const snapshot = await terminalsApi.outputSince(terminalId, 0)
        if (disposed) return
        // Сервер сообщает, что часть вывода вытеснена из кольцевого буфера.
        if (snapshot.truncated) setTruncated(true)
        // Снимок — **одна** запись: снимаем `replaying` по её завершении.
        await writeSnapshot(stripEmulatorQueries(snapshot.data))
        cursor = snapshot.nextSeq
        lastSeq = snapshot.nextSeq
      } catch {
        // Снимок недоступен — поток отдаст вывод сам.
      } finally {
        // Колбэк не вызвался/ошибка записи — снимаем флаг до подключения потока.
        replaying = false
      }
      if (disposed) return

      // Теперь подгоняем под вьюпорт (реплей уже был на исходном размере).
      try {
        fitAddon.fit()
      } catch {
        // Контейнер ещё не имеет размеров — подгонка повторится по ResizeObserver.
      }
      // Снимок записан и геометрия подогнана — затенение пересчитываем.
      updateScrollShadow()

      // Завершённый терминал: потока вывода нет (сервер его не отдаёт) —
      // показываем сохранённый вывод и ждём «Перезапустить терминал».
      if (terminal.status === 'exited') return

      await runTerminalStreamSession({
        terminalId,
        since: cursor,
        signal: controller.signal,
        onChunk: ({ seq, data }) => {
          if (disposed || !data) return
          if (seq > lastSeq) lastSeq = seq
          term.write(data)
        },
        onExit: (info) => {
          if (disposed) return
          setStreamExit(info)
        },
        onState: (state) => {
          if (disposed) return
          setConnection(state)
        },
      })
    })()

    // Затенение краёв: обновляется на прокрутке (два независимых признака —
    // сверху/снизу есть контент), после подгонки и после записи снимка.
    const scrollSub = term.onScroll(updateScrollShadow)
    updateScrollShadow()

    return () => {
      disposed = true
      scrollSub.dispose()
      controller.abort()
      observer?.disconnect()
      if (fitTimer) clearTimeout(fitTimer)
      if (resizeTimer) clearTimeout(resizeTimer)
      if (inputTimer) clearTimeout(inputTimer)
      try {
        term.dispose()
      } catch {
        // Уже уничтожен.
      }
      termRef.current = null
      fitRef.current = null
    }
    // Пересоздание — только при смене терминала (или после перезапуска):
    // смена геометрии/статуса приходит событием и не должна перезапускать
    // поток (иначе вывод переигрывался бы с начала). Настройки внешнего вида
    // применяются отдельно (палитра — мгновенно, шрифт — при следующем
    // открытии: xterm не умеет менять шрифт на лету).
  }, [terminalId, terminal?.id, restartNonce])

  // Право ввода — обновляем на живой xterm (пересоздания не требует).
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    term.options.disableStdin = terminal ? !terminal.can_write : false
  }, [terminal?.can_write])

  // Смена палитры — перекраска без пересоздания.
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    term.options.theme = {
      background: palette.background,
      foreground: palette.foreground,
      cursor: palette.cursor,
      cursorAccent: palette.cursorAccent,
      selectionBackground: palette.selectionBackground,
      black: palette.black,
      red: palette.red,
      green: palette.green,
      yellow: palette.yellow,
      blue: palette.blue,
      magenta: palette.magenta,
      cyan: palette.cyan,
      white: palette.white,
      brightBlack: palette.brightBlack,
      brightRed: palette.brightRed,
      brightGreen: palette.brightGreen,
      brightYellow: palette.brightYellow,
      brightBlue: palette.brightBlue,
      brightMagenta: palette.brightMagenta,
      brightCyan: palette.brightCyan,
      brightWhite: palette.brightWhite,
    }
  }, [palette])

  const handleClose = useCallback(async () => {
    if (!terminalId) return
    // Закрытие завершённого терминала безопасно; живой — сначала подтверждаем
    // (закрытие убивает PTY и запущенные в нём процессы).
    if (terminal && terminal.status !== 'exited') {
      const ok = await confirm({
        title: t('terminals.confirm.stopTitle'),
        message: t('terminals.confirm.stopMessage', {
          name: terminal.title || terminal.shell || terminal.id,
        }),
        confirmLabel: t('terminals.action.stop'),
        variant: 'danger',
        icon: 'stop',
      })
      if (!ok) return
    }
    void closeTerminal(terminalId)
  }, [closeTerminal, terminal, terminalId, t])

  const handleReload = useCallback(() => {
    void loadTerminals(terminal?.projectId ? { projectId: terminal.projectId } : undefined)
  }, [loadTerminals, terminal?.projectId])

  /**
   * Перезапуск терминала: сервер поднимает новую PTY (id терминала тот
   * же), клиент пересоздаёт эмулятор и заново читает вывод **с нуля**
   * (`outputSince(id, 0)`) — история снимка остаётся доступной (прокрутить
   * вверх), live-вывод продолжается с курсора снимка.
   */
  const handleRestart = useCallback(async () => {
    if (!terminalId || restarting) return
    setRestarting(true)
    try {
      const fresh = await terminalsApi.restart(terminalId)
      if (fresh?.id) {
        useTerminalsStore.setState((state) => ({
          terminalsById: {
            ...state.terminalsById,
            [fresh.id]: { ...state.terminalsById[fresh.id], ...fresh },
          },
          order: state.order.includes(fresh.id) ? state.order : [fresh.id, ...state.order],
        }))
      }
      setStreamExit(null)
      // Новый эмулятор: `restartNonce` пересоздаёт xterm-сессию, и та заново
      // читает снимок вывода с нуля (`term.reset()` не нужен — эмулятор новый,
      // поэтому история не теряется).
      setTruncated(false)
      setRestartNonce((nonce) => nonce + 1)
      notify({
        text: t('terminal.restart.done'),
        type: 'success',
        category: 'system',
      })
    } catch (err) {
      notify({
        text: t('terminal.restart.failed', {
          error: err instanceof Error ? err.message : t('common.error'),
        }),
        type: 'error',
        category: 'error',
      })
    } finally {
      setRestarting(false)
    }
  }, [notify, restarting, t, terminalId])

  /** Начать переименование: заголовок терминала уходит в инлайн-поле. */
  const handleStartRename = useCallback(() => {
    renameSettledRef.current = false
    setRenameValue(terminal?.title ?? '')
    setRenaming(true)
  }, [terminal?.title])

  /** Отмена переименования (Esc) — имя прежнее. */
  const handleCancelRename = useCallback(() => {
    renameSettledRef.current = true
    setRenaming(false)
  }, [])

  /**
   * Сохранение переименования (Enter или blur).
   *
   * Пустое имя — **сброс** заголовка (`title: null`): терминал снова
   * называется оболочкой/id. Заголовок **вкладки** не трогаем: вкладка-сессия
   * называется по имени сессии.
   */
  const handleCommitRename = useCallback(async () => {
    if (renameSettledRef.current) return
    renameSettledRef.current = true
    setRenaming(false)
    if (!terminalId) return
    const value = renameValue.trim()
    const updated = await renameTerminal(terminalId, value === '' ? null : value)
    if (updated) {
      notify({ text: t('terminal.rename.done'), type: 'success', category: 'system' })
      return
    }
    notify({
      text: t('terminal.rename.failed', {
        error: useTerminalsStore.getState().error ?? t('common.error'),
      }),
      type: 'error',
      category: 'error',
    })
  }, [notify, renameTerminal, renameValue, t, terminalId])

  /**
   * Строки контекста: выделение (если есть) — иначе хвост буфера.
   *
   * Буфер читается из живого xterm, поэтому контекст всегда соответствует
   * тому, что человек видит на экране.
   */
  const collectContextLines = useCallback((): string[] => {
    const term = termRef.current
    if (!term) return []
    const selection = term.getSelection()
    if (selection && selection.trim() !== '') {
      return tailLines(selection, TERMINAL_CONTEXT_LINES)
    }
    return readTerminalBufferLines(term, TERMINAL_CONTEXT_LINES)
  }, [])

  // Ref на сборщик строк: хоткей xterm живёт в эффекте создания терминала,
  // а колбэк меняется при каждом рендере.
  const collectContextLinesRef = useRef(collectContextLines)
  collectContextLinesRef.current = collectContextLines

  /** Открыть чат привязанной сессии (переход «терминал → сессия»). */
  const handleOpenSession = useCallback(() => {
    const sessionId = terminal?.sessionId
    if (!sessionId) return
    const name = sessionNames.get(sessionId) ?? sessionId
    useUIStore.getState().openTab({
      id: `chat-${sessionId}`,
      type: 'chat',
      title: name,
      data: { sessionId },
      preview: true,
    })
  }, [sessionNames, terminal?.sessionId])

  /** «Спросить агента»: док с полем вопроса и автоконтекстом (тумблер). */
  const handleAskAgent = useCallback(() => {
    setDock((current) => (current ? null : { lines: collectContextLines() }))
  }, [collectContextLines])

  /**
   * «Прикрепить вывод»: блок вывода — в черновик композера сессии.
   *
   * Формат блока — как у тула `terminal_read` (`[CONTENT …]`…`[CONTENT END]`),
   * чтобы модель прочитала прикреплённый вывод так же, как вывод, прочитанный
   * тулом. Привязки к сессии нет — прикреплять некуда: тост и выход.
   */
  const handleAttachOutput = useCallback(() => {
    const sessionId = terminal?.sessionId
    if (!sessionId) {
      notify({
        text: t('terminal.attach.noSession'),
        type: 'warning',
        category: 'system',
      })
      return
    }
    const lines = collectContextLines()
    const block = buildTerminalReadBlock({
      terminalId: terminal?.id ?? terminalId,
      status: terminal?.status ?? 'running',
      lines,
    })
    const drafts = useComposerDraftsStore.getState()
    const existing = drafts.textBySession[sessionId] ?? ''
    drafts.setText(sessionId, existing ? `${existing}\n${block}` : block)
    const name = sessionNames.get(sessionId) ?? sessionId
    useUIStore.getState().openTab({
      id: `chat-${sessionId}`,
      type: 'chat',
      title: name,
      data: { sessionId },
    })
    notify({
      text: t('terminal.attach.done'),
      type: 'success',
      category: 'message',
      sessionId,
    })
  }, [collectContextLines, notify, sessionNames, t, terminal?.id, terminal?.sessionId, terminal?.status, terminalId])

  if (missing) {
    return (
      <div className="flex flex-1 items-center justify-center bg-background p-6">
        <div className="flex flex-col items-center gap-3 text-center">
          <Icon name="terminal-box" className="size-8 text-muted-foreground" />
          <p className="text-sm text-foreground">{t('terminal.notFound')}</p>
          <p className="text-xs text-muted-foreground">{t('terminal.finishedHint')}</p>
        </div>
      </div>
    )
  }

  const readOnly = terminal ? !terminal.can_write : false
  const finished = terminal ? terminal.status === 'exited' : false
  const exitCode = terminal?.exitCode ?? streamExit?.exitCode ?? null

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col bg-background">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5">
        <Icon name="terminal-box" className="size-4 shrink-0 text-muted-foreground" />
        {renaming ? (
          <input
            data-testid="terminal-rename-input"
            value={renameValue}
            onChange={(event) => setRenameValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void handleCommitRename()
                return
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                handleCancelRename()
              }
            }}
            onBlur={() => {
              void handleCommitRename()
            }}
            placeholder={t('terminal.rename.placeholder')}
            aria-label={t('terminal.rename.title')}
            autoFocus
            className="min-w-0 max-w-[16rem] flex-1 rounded-sm border border-border bg-background px-1.5 py-0.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        ) : (
          <>
            <span className="truncate text-xs font-medium text-foreground" data-testid="terminal-title">
              {terminal?.title || terminal?.shell || t('terminal.title')}
            </span>
            <button
              type="button"
              className="shrink-0 rounded-sm p-0.5 text-muted-foreground hover:bg-interactive-hover hover:text-foreground"
              onClick={handleStartRename}
              title={t('terminal.rename.title')}
              aria-label={t('terminal.rename.title')}
              data-testid="terminal-rename"
            >
              <Icon name="pencil" className="size-3" />
            </button>
          </>
        )}
        <span className="shrink-0 rounded-full bg-surface-muted px-2 py-0.5 text-[10px] text-muted-foreground">
          {t(statusKey(terminal?.status ?? 'running'))}
        </span>
        {readOnly && (
          <span
            data-testid="terminal-readonly-badge"
            className="shrink-0 rounded-full bg-surface-muted px-2 py-0.5 text-[10px] text-muted-foreground"
          >
            {t('terminal.readOnly')}
          </span>
        )}
        {connection !== 'live' && (
          <span
            data-testid="terminal-connection"
            className="shrink-0 rounded-full bg-surface-muted px-2 py-0.5 text-[10px] text-muted-foreground"
          >
            {connection === 'reconnecting'
              ? t('terminal.reconnecting')
              : t('terminal.connectionLost')}
          </span>
        )}
        {truncated && (
          <span
            data-testid="terminal-output-truncated"
            className="shrink-0 rounded-full bg-surface-muted px-2 py-0.5 text-[10px] text-muted-foreground"
          >
            {t('terminal.outputTruncated')}
          </span>
        )}
        {exitCode !== null && exitCode !== undefined && (
          <span className="shrink-0 text-[10px] text-muted-foreground">
            {t('terminal.exitCode', { code: exitCode })}
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {finished && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void handleRestart()}
              disabled={restarting}
              title={t('terminal.restart.title')}
              aria-label={t('terminal.restart.title')}
              data-testid="terminal-restart"
            >
              <Icon
                name={restarting ? 'loader-2' : 'refresh'}
                className={cn('size-3', restarting && 'animate-spin')}
              />
              {t('terminal.restart.action')}
            </Button>
          )}
          {terminal?.sessionId && (
            <button
              type="button"
              className="rounded-sm p-1 text-muted-foreground hover:bg-interactive-hover hover:text-foreground"
              onClick={handleOpenSession}
              title={t('terminal.openSession')}
              aria-label={t('terminal.openSession')}
              data-testid="terminal-open-session"
            >
              <Icon name="chat-new" className="size-3.5" />
            </button>
          )}
          <button
            type="button"
            className="rounded-sm p-1 text-muted-foreground hover:bg-interactive-hover hover:text-foreground"
            onClick={handleAttachOutput}
            title={t('terminal.attach.action')}
            aria-label={t('terminal.attach.action')}
            data-testid="terminal-attach-output"
          >
            <Icon name="clipboard" className="size-3.5" />
          </button>
          <button
            type="button"
            className={cn(
              'rounded-sm p-1 text-muted-foreground hover:bg-interactive-hover hover:text-foreground',
              dock && 'bg-primary/10 text-primary',
            )}
            onClick={handleAskAgent}
            title={t('terminal.ask.action')}
            aria-label={t('terminal.ask.action')}
            aria-pressed={dock !== null}
            data-testid="terminal-ask-agent"
          >
            <Icon name="robot-2" className="size-3.5" />
          </button>
          <button
            type="button"
            className="rounded-sm p-1 text-muted-foreground hover:bg-interactive-hover hover:text-foreground"
            onClick={handleReload}
            title={t('terminal.refresh')}
            aria-label={t('terminal.refresh')}
            data-testid="terminal-refresh"
          >
            <Icon name="refresh" className="size-3.5" />
          </button>
          <button
            type="button"
            className="rounded-sm p-1 text-muted-foreground hover:bg-interactive-hover hover:text-foreground"
            onClick={handleClose}
            title={t('terminal.close')}
            aria-label={t('terminal.close')}
            data-testid="terminal-close"
          >
            <Icon name="close" className="size-3.5" />
          </button>
        </div>
      </div>

      <div className="relative min-h-0 flex-1">
        {/* Зазор терминала — на **обёртке**, а не на измеряемом контейнере.
            `FitAddon` считает строки как `floor(getComputedStyle(parent).height
            / cellHeight)`, а при `box-sizing: border-box` это значение
            **включает padding родителя**. Padding на самом контейнере давал
            лишнюю строку, и последняя строка обрезалась краем
            (`overflow-hidden`). Поэтому padding снаружи: fit видит ровно ту
            площадь, в которую рисует. */}
        <div className="h-full w-full p-2">
          <div
            ref={containerRef}
            data-testid="terminal-container"
            className="h-full w-full min-w-0 overflow-hidden"
          />
        </div>
        {/* Затенение как в чате: край гаснет только когда за ним есть контент.
            Высота — как в чате (`--scroll-shadow-size: 3rem`). */}
        {shadow.hasTop && (
          <div
            aria-hidden
            data-testid="terminal-fade-top"
            className="pointer-events-none absolute inset-x-0 top-0 h-12"
            style={{ background: `linear-gradient(to bottom, ${palette.background}, transparent)` }}
          />
        )}
        {shadow.hasBottom && (
          <div
            aria-hidden
            data-testid="terminal-fade-bottom"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-12"
            style={{ background: `linear-gradient(to top, ${palette.background}, transparent)` }}
          />
        )}
        {finished && (
          <div className="pointer-events-none absolute inset-x-0 top-0 flex justify-center p-2">
            <span className="rounded-full bg-surface-card px-3 py-1 text-xs text-foreground">
              {t('terminal.finished')}
            </span>
          </div>
        )}
      </div>

      {/* Док «Спросить агента» занимает место в колонке, а не перекрывает
          нижние строки терминала: контейнер уменьшается и xterm делает fit. */}
      {dock && terminal && (
        <TerminalAskDock
          terminal={terminal}
          lines={dock.lines}
          onClose={() => setDock(null)}
        />
      )}

      <TerminalQuickKeys
        onKey={(sequence) => {
          void useTerminalsStore.getState().sendInput(terminalId, sequence)
        }}
      />
    </div>
  )
}
