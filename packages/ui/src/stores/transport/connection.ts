// Подключение, реконнект и готовность транспорта (ADR-095, шаг T5
// декомпозиции `transportStore.ts`).
//
// Здесь всё, что отвечает на вопрос «есть ли связь и в какой она фазе»:
// единственный `TransportClient` (ADR-024: второго сокета/EventSource не
// заводим), идемпотентность `connect()` и резерв `connectingKind` на время
// асинхронной сверки версии (ADR-118 §8), фоллбек WS→SSE в режиме `auto`
// (ADR-008/ADR-009), фазы связи `connecting | online | reconnecting | offline`
// (ADR-123), разлогин по auth-коду канала (`4401` на WS/SSE → `expireSession`,
// ADR-123/auth B2), ресинк после реконнекта (`resyncAfterReconnect`: список
// сессий, табы удалённых сессий, история активного чата, границы живого хода из
// снимка DTO) и сетевые слушатели браузера.
//
// Границы модуля:
// - своего состояния сессии у него нет: связь — процессное состояние одного
//   клиента, поэтому `transport`/`activeKind`/`everConnected` живут здесь, а
//   **публичное** состояние (`phase`/`connected`/`versionMismatch`) — в сторе
//   фасада: модуль пишет его через зарегистрированный `api()`;
// - **обратного импорта** из `transportStore.ts` нет (иначе цикл «фасад ↔
//   модуль»): фасад регистрирует стор вызовом `registerConnectionStore`;
// - пульс сессии (auth B2) — `lib/api/sessionPulse.ts`; независимая проверка
//   сессии от связи не зависит и живёт там же.

import {
  MESSAGE_MODEL_UNSUPPORTED_CLOSE_CODE,
  TransportClient,
  type TransportDisconnectReason,
  type TransportKind,
} from '@/lib/api/transport'
import { useChatStore } from '../chatStore'
import { useSessionsStore } from '../sessionsStore'
import { useUIStore } from '../useUIStore'
import { useInstanceCapabilitiesStore } from '../instanceCapabilitiesStore'
import { MESSAGES_PAGE_LIMIT } from '@/lib/api/messages'
import { synthApi } from '@/lib/api/synthApi'
import { expireSession } from '@/lib/api/sessionPulse'
import { notifyMessage } from '@/hooks/useNotification'
import { i18nText } from '@/lib/i18n/text'
import { MESSAGE_MODEL_VERSION, supportsMessageModel } from '@itphx/synth-shared/types'
import type { TransportMode } from '../useUIStore'
import { createDispatcher } from './dispatcher'
import { maxEventSeq } from './event-seq'
import { applyHistoryPage } from './history'
import { restoreLiveTurnFromSession } from './live-turn'


/**
 * Фаза связи — источник истины для индикации в UI. `connected` оставлен без
 * изменения семантики (на нём завязаны Header и тесты), но он не различает
 * «первое подключение» и «потеря связи», поэтому для баннера/индикатора
 * используется `phase`.
 */
export type ConnectionPhase = 'connecting' | 'online' | 'reconnecting' | 'offline'

/**
 * Что соединению нужно от стора транспорта (подмножество `TransportState`).
 *
 * Структурный тип, а не импорт фасада: `connection → transportStore` замкнул бы
 * цикл «фасад ↔ модуль».
 */
export interface ConnectionStateView {
  transportMode: TransportMode
  connected: boolean
  activeTransport: TransportKind
  phase: ConnectionPhase
  phaseSince: number
  hasEverConnected: boolean
  versionMismatch: boolean
  connect: (mode: TransportMode, override?: 'ws' | 'sse') => void
}

export interface ConnectionStore {
  get: () => ConnectionStateView
  set: (patch: Partial<ConnectionStateView>) => void
}

let storeApi: ConnectionStore | null = null

/**
 * Зарегистрировать стор фасада (вызывается один раз при его создании).
 *
 * Обратной ссылки на `useTransportStore` у модуля нет: он не знает, кто именно
 * его подключил, — и цикл «фасад ↔ модуль» не возникает.
 */
export function registerConnectionStore(store: ConnectionStore): void {
  storeApi = store
}

function api(): ConnectionStore {
  if (!storeApi) throw new Error('connection: стор не зарегистрирован (registerConnectionStore)')
  return storeApi
}

let transport: TransportClient | null = null
let transportReady = false
// Эффективный транспорт текущего клиента: 'ws' | 'sse' пока идёт подключение
// или соединение живо; null — клиент сброшен (disconnect/разрыв). Вместе с
// transport.getTransport() даёт идемпотентность connect() к тому же транспорту.
let activeKind: 'ws' | 'sse' | null = null
/**
 * Синхронный резерв режима на время асинхронного старта (ADR-118 §8).
 *
 * `connect()` сначала спрашивает `GET /api/v2/meta` и только потом зовёт
 * `client.connect()`, поэтому до этого момента `client.getTransport()` ещё
 * `disconnected` и guard идемпотентности его не видел. Двойной вызов в этом
 * окне (dev: StrictMode / профиль-настройка транспорта приходит после первого
 * маунта) создавал **второй** клиент, а первый оставался жить и доставлял те же
 * события второй раз (чанки применялись дважды). Резерв закрывает окно: пока
 * `connectingKind === actualMode`, повторный connect к тому же транспорту
 * пропускается.
 */
let connectingKind: 'ws' | 'sse' | null = null
/**
 * Было ли соединение в этой загрузке страницы. Первое подключение — обычный
 * старт; все следующие (после обрыва/возврата из фона/`restart`) — реконнект,
 * после которого нужен ресинк ленты и списка сессий.
 */
let everConnected = false
/** Ресинк уже запущен в текущем эпизоде соединения (WS: `onConnect` + `onBackendReady`). */
let resyncDoneThisEpisode = false

/** Сброс модульного состояния ресинка (тесты; между наборами держится модулем). */
export function __resetTransportResyncForTests(): void {
  everConnected = false
  resyncDoneThisEpisode = false
}

/** Перевести фазу связи, не сбрасывая `phaseSince`, если фаза не изменилась. */
function setPhaseIfChanged(next: ConnectionPhase): void {
  const state = api().get()
  if (state.phase === next) return
  api().set({ phase: next, phaseSince: Date.now() })
}

/** Успешное подключение: `online` и признак «связь уже была». */
function markOnline(): void {
  const state = api().get()
  const patch: Partial<ConnectionStateView> = { hasEverConnected: true }
  if (state.phase !== 'online') {
    patch.phase = 'online'
    patch.phaseSince = Date.now()
  }
  api().set(patch)
}

/** Зафиксировать успешное подключение: первый раз — запомнить, дальше — ресинк. */
function noteConnected(): void {
  if (!everConnected) {
    everConnected = true
    resyncDoneThisEpisode = true
    return
  }
  if (resyncDoneThisEpisode) return
  resyncDoneThisEpisode = true
  void resyncAfterReconnect().catch(() => {})
}

export function isTransportConnected(): boolean {
  return transportReady
}

/**
 * Ресинк после восстановления транспорта (PWA вернулась из фона / реконнект).
 *
 * Пока связи не было, другие клиенты могли удалить сессии и сообщения —
 * события об этом потеряны. После переподключения:
 * 1. перечитываем список сессий;
 * 2. закрываем center-tab'ы `chat-*`, чьих сессий больше нет (и чистим ленту);
 * 3. активному чату перечитываем историю — состав ленты приходит из снимка
 *    (`mergeServerMessages` убирает удалённые сообщения).
 *
 * Ошибки глушим: ресинк — уточнение, а не источник правды о ходе.
 *
 * Экспортируется для юнит-теста реконнекта (`resyncAfterReconnect` дёргается
 * только из `noteConnected`, поднять полноценный сокет в тесте нельзя).
 */
export async function resyncAfterReconnect(): Promise<void> {
  if (api().get().versionMismatch) return
  await useSessionsStore.getState().loadSessions()
  if (api().get().versionMismatch) return

  const known = new Set(useSessionsStore.getState().sessions.map((s) => s.id))
  for (const tab of [...useUIStore.getState().centerTabs]) {
    if (!tab.id.startsWith('chat-')) continue
    const sessionId = tab.id.slice('chat-'.length)
    if (!sessionId || known.has(sessionId)) continue
    useUIStore.getState().closeTab(tab.id)
    useChatStore.getState().clearSession(sessionId)
  }

  const activeTabId = useUIStore.getState().activeCenterTabId
  if (!activeTabId || !activeTabId.startsWith('chat-')) return
  const activeSessionId = activeTabId.slice('chat-'.length)
  if (!activeSessionId || !known.has(activeSessionId)) return
  try {
    const r = await synthApi.getSessionMessages(activeSessionId, { limit: MESSAGES_PAGE_LIMIT })
    applyHistoryPage(activeSessionId, r)
  } catch {
    // история недоступна — оставляем живое состояние ленты
  }
  // После реконнекта серверные признаки хода — источник истины: если маркеры
  // остались от убитого процесса, `restoreLiveTurnFromSession` закроет
  // зависший ход (иначе UI вечно показывал бы активность).
  //
  // Обратное тоже верно — и это отдельный класс дефекта (репорт): журнал
  // событий живёт в памяти процесса и рестарт его **не переживает**,
  // `turn.started`/`step.started` повторно не приходят, а ход на сервере
  // продолжается. Без снимка DTO клиент не открывает ни ход, ни шаг, и все
  // дельты молча отбрасываются (`ensureLiveMessage` → `undefined`). Поэтому
  // снимок читается **всегда** для активной chat-вкладки, а не только на
  // открытии вкладки (`ChatTab` → `restoreLiveTurnFromSession`).
  try {
    const session = await synthApi.getSession(activeSessionId)
    restoreLiveTurnFromSession(activeSessionId, session)
  } catch {
    // данные сессии недоступны — живое состояние не трогаем
  }
}

// Очистка при HMR (hot module replacement)
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    transport?.disconnect();
    transport = null;
    transportReady = false;
    activeKind = null;
    connectingKind = null;
    if (typeof window !== 'undefined') {
      window.removeEventListener('offline', onBrowserOffline);
      window.removeEventListener('online', onBrowserOnline);
    }
  });
}

/**
 * Подключение транспорта: идемпотентно, с резервом режима и сверкой версии
 * модели сообщений (ADR-118 §8). Первое подключение — `connecting`, каждое
 * следующее — `reconnecting` (связь уже была).
 */
export function connectTransport(mode: TransportMode, override?: 'ws' | 'sse'): void {
  const actualMode = override || (mode === 'sse' ? 'sse' as const : 'ws' as const)

  // Идемпотентность: к тому же эффективному транспорту уже подключаемся или
  // подключены. Раньше это пересоздавало клиент и закрывало CONNECTING-сокет
  // (auto→ws + сохранённый prefs ws = один и тот же транспорт — см. ADR-024).
  // `connectingKind` закрывает окно асинхронного старта (проверка `/meta`):
  // клиент уже создан и зарезервирован, но `getTransport()` ещё `disconnected`.
  if (
    transport
    && activeKind === actualMode
    && (connectingKind === actualMode || transport.getTransport() === actualMode)
  ) {
    console.debug('[TransportStore] connect skipped (already', actualMode, ')')
    return
  }

  transport?.disconnect()
  transport = null
  transportReady = false
  activeKind = null
  connectingKind = null
  resyncDoneThisEpisode = false

  // Первое подключение — `connecting`, любое следующее — `reconnecting`
  // (связь уже была, значит это восстановление, а не старт приложения).
  const startPhase: ConnectionPhase = api().get().hasEverConnected ? 'reconnecting' : 'connecting'
  // `connecting` — всегда новый эпизод старта (в т.ч. поздний логин после
  // долгого простоя на экране входа): отметку времени обновляем, иначе
  // баннер «нет связи» вспыхнул бы сразу из-за старого phaseSince.
  if (api().get().phase !== startPhase || startPhase === 'connecting') {
    api().set({ phase: startPhase, phaseSince: Date.now() })
  }

  console.debug('[TransportStore] Connecting:', actualMode, '(mode=', mode, ')')
  const dispatcher = createDispatcher()

  const client = new TransportClient({
    // События покинутого клиента (обрыв/пересоздание/асинхронный старт в
    // пользу нового) не применяем: иначе одно событие доезжает дважды —
    // дельты складываются в задвоенный текст.
    onEvent: (event) => {
      if (transport !== client) return
      dispatcher(event)
    },
    onConnect: () => {
      if (transport !== client) return
      activeKind = actualMode
      if (actualMode === 'sse') {
        transportReady = true
        api().set({ connected: true, activeTransport: 'sse' })
        console.debug('[TransportStore] Connected (SSE):', client.getTransport())
        // SSE готов уже на `onopen`; WS ждёт кадр `connected` от backend.
        markOnline()
      } else {
        // WS: сокет открыт, но backend ещё не зарегистрировал клиента —
        // `online` только по `onBackendReady` (ниже).
        api().set({ connected: true })
        console.debug('[TransportStore] WS socket open, waiting for backend ready...')
      }
      noteConnected()
    },
    onBackendReady: () => {
      if (transport !== client) return
      activeKind = actualMode
      transportReady = true
      api().set({ connected: true, activeTransport: 'ws' })
      console.debug('[TransportStore] Backend ready:', client.getTransport())
      markOnline()
      noteConnected()
    },
    onDisconnect: (reason, closeCode) => {
      if (transport !== client) return
      // Обрыв/ручное закрытие: клиент больше не считается «активным» —
      // иначе форс-реконнект (ConnectionStatus) и auto-fallback WS→SSE
      // блокировались бы guard'ом идемпотентности.
      activeKind = null
      connectingKind = null
      transportReady = false
      // Следующее успешное подключение — новый эпизод: ресинк нужен снова.
      resyncDoneThisEpisode = false
      api().set({ connected: false })
      console.debug('[TransportStore] Disconnected:', reason)

      if (reason === 'manual') {
        // Выход из аккаунта: это не «потеря связи», а штатная остановка.
        setPhaseIfChanged('connecting')
        return
      }
      if (reason === 'auth') {
        // Канал закрыт сервером: `4401` — истёкшая сессия, `1008` —
        // несовместимый клиент. Реконнект и фоллбэк WS→SSE по этим причинам
        // **не** делаем: они не лечатся переподключением (сессию обновляет
        // только вход, версию — перезагрузка).
        if (closeCode === MESSAGE_MODEL_UNSUPPORTED_CLOSE_CODE) {
          // Не истёкшая сессия: разлогинивать нельзя. Но и «online» показывать
          // нечего — честная фаза потери связи, баннер даёт «Повторить».
          setPhaseIfChanged('reconnecting')
          return
        }
        // Идемпотентно: параллельные 401/закрытия дают один разлогин и одно
        // уведомление (`authPhase` уже `guest` при повторном входе сюда),
        // а транспорт останавливается через `disconnect('auth')`.
        expireSession()
        return
      }
      if (reason !== 'restart') {
        // network | heartbeat и прочие обрывы — восстанавливаемся.
        setPhaseIfChanged('reconnecting')
      }

      const failed = transport
      const failedKind = failed?.getTransport()

      // Одноразовый fallback WS→SSE в режиме auto. Для SSE (и когда транспорта
      // нет) НЕ пересоздаём клиент — TransportClient сам переподключается через
      // scheduleReconnect() с экспоненциальным backoff.
      if (api().get().transportMode === 'auto' && failedKind === 'ws' && failed) {
        console.debug('[TransportStore] Auto-fallback: switching to SSE')
        transport = null
        failed.disconnect()
        api().get().connect('auto', 'sse')
      }
    },
  })

  activeKind = actualMode
  connectingKind = actualMode
  transport = client
  // ADR-118 §8: **fail-closed** сверка версий модели сообщений. Сначала
  // возможности инстанса (`GET /api/v2/meta` — через
  // `instanceCapabilitiesStore`, единственную точку обращения к `/meta`);
  // при несовпадении — отказ подключения с понятным сообщением (тихая
  // деградация запрещена).
  const startTransport = (since: number | undefined) => {
    connectingKind = null
    // Без точки догона второй аргумент не передаём (чистый контракт connect).
    if (since === undefined) client.connect(actualMode)
    else client.connect(actualMode, { since })
  }
  void Promise.resolve()
    // `force: true` — сверка версий идёт против **живого** сервера: кэш
    // (60 с) мог бы скрыть обновление `messageModel` и привести к циклу
    // переподключений (сервер отклоняет клиента с 1008).
    .then(() => useInstanceCapabilitiesStore.getState().load({ force: true }))
    .then((caps) => {
      // Пока шла проверка, клиент мог быть заменён/сброшен — стартовать
      // покинутый клиент нельзя (иначе он жил бы параллельно с новым).
      if (transport !== client) return
      // Мета недоступна (`caps === null`) — подключаемся: гейт на сервере всё
      // равно отклонит несовместимый клиент.
      if (caps && !supportsMessageModel(caps)) {
        connectingKind = null
        activeKind = null
        transportReady = false
        api().set({ connected: false, activeTransport: 'disconnected', versionMismatch: true })
        notifyMessage({
          text: i18nText('chat.error.messageModelMismatch', {
            client: String(MESSAGE_MODEL_VERSION),
            server: String(caps?.messageModel ?? '?'),
          }),
          type: 'error',
          category: 'error',
        })
        client.disconnect()
        return
      }
      api().set({ versionMismatch: false })
      startTransport(maxEventSeq())
    })
    .catch(() => {
      if (transport !== client) return
      // Неожиданная ошибка загрузки возможностей (сам стор глотает ошибку
      // сети и отдаёт `null`) — подключаемся: гейт `messageModel=2` на
      // сервере всё равно откажет несовместимый клиент.
      api().set({ versionMismatch: false })
      startTransport(maxEventSeq())
    })
}

/** Штатная остановка транспорта. `reason: 'auth'` — истёкшая сессия. */
export function disconnectTransport(reason: TransportDisconnectReason = 'manual'): void {
  transport?.disconnect(reason)
  transport = null
  transportReady = false
  activeKind = null
  connectingKind = null
  api().set({ connected: false, activeTransport: 'disconnected' })
  setPhaseIfChanged('connecting')
}

/** Принудительный перезапуск в обход guard'а идемпотентности `connect()`. */
export function restartTransport(): void {
  // Текущий эффективный транспорт: в режиме `auto` это фактический ws/sse
  // (после fallback — sse), а не «auto» — перезапускаем ровно его.
  const kind = activeKind
  console.debug('[TransportStore] Restart transport:', kind)
  transport?.disconnect('restart')
  transport = null
  transportReady = false
  activeKind = null
  connectingKind = null
  resyncDoneThisEpisode = false
  api().set({ connected: false, activeTransport: 'disconnected' })
  // `restart` сам по себе не «потеря»: фазу выставит `connect()` —
  // `reconnecting`, если связь уже была (phaseSince сохранится, если фаза та же).
  api().get().connect(api().get().transportMode, kind ?? undefined)
}

/**
 * Клиент, если соединение живо и это WS (`null` — HTTP-путь).
 *
 * Ответ на подтверждение и «Стоп» уходят WS-кадром только при живом WS: у SSE
 * кадра нет, а после обрыва клиент уже сброшен (`transport = null`).
 */
export function wsTransportClient(): TransportClient | null {
  return transport && transportReady && transport.getTransport() === 'ws' ? transport : null
}

/**
 * Фаза связи по событиям сети браузера: `offline` при уже потерянной связи —
 * `offline` (сервер точно недоступен), `online` — `reconnecting` и немедленная
 * попытка (её делает `TransportClient.resume()` на том же событии; здесь только
 * фаза, чтобы UI не ждал следующего backoff-тика).
 */
function onBrowserOffline(): void {
  const state = api().get()
  if (state.phase === 'online') setPhaseIfChanged('reconnecting')
  else if (state.phase !== 'offline') setPhaseIfChanged('offline')
}

function onBrowserOnline(): void {
  if (api().get().phase === 'online') return
  setPhaseIfChanged('reconnecting')
}

if (typeof window !== 'undefined') {
  window.addEventListener('offline', onBrowserOffline)
  window.addEventListener('online', onBrowserOnline)
}

/** Снять сетевые слушатели (HMR/тесты): без этого при перезагрузке модуля они дублируются. */
export function __detachConnectionPhaseListenersForTests(): void {
  if (typeof window === 'undefined') return
  window.removeEventListener('offline', onBrowserOffline)
  window.removeEventListener('online', onBrowserOnline)
}
