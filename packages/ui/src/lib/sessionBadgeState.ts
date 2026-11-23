// sessionBadgeState: **единственный** источник цвета названия сессии и точки
// статуса в левом дереве (ADR-118 §1, PROP-143).
//
// Почему отдельная чистая функция, а не логика в `TreeNode`/`ProjectsTab`:
// цвет названия и точка статуса — одно состояние, которое читают сразу два
// места (строка дерева и заголовок таба). Две копии `if`-ов расходятся: так уже
// было с меткой «ждёт подтверждения» (живой стор vs DTO-счётчик). Здесь модель
// без сторов, React и API — вход только из DTO сессии + живые счётчики клиента,
// выход — тон, точка и ключ локализации для `aria-label`. Компоненты будут
// вызывать её и рендерить результат.
//
// Источники входа:
//   - `session` — сводка DTO (`GET /sessions`): `status.last_turn` (durable
//     исход последнего хода), `status.queue_stopped`, `pending_approvals`,
//     `activity`, `parent_id`, `todos`;
//   - `live`    — живые счётчики клиента (стрим хода, очередь, вопрос агента,
//     подтверждения прав из стора);
//   - `ackedTurnKey` — локальная метка «просмотрено»: ключ **увиденного**
//     исхода последнего хода (`turnKey`, формат `"<outcome>|<at>"`). Ключ
//     совпал — человек этот исход уже видел, красить нечего.

import type { SessionData } from '@/lib/api/sessions'

/**
 * Тон названия сессии в дереве.
 *
 * - `neutral` — ничего особенного (тон не перебивает обычный текст);
 * - `caution` — требуется действие человека (права/вопрос/остановка очереди);
 * - `warning` — активность прекратилась, а исход ещё не просмотрен: имя жёлтое;
 * - `error` — критическая ошибка последнего хода;
 * - `success` — работы завершены (ход успешен, открытых todo нет).
 */
export type SessionLabelTone = 'neutral' | 'caution' | 'warning' | 'error' | 'success'

/**
 * Точка статуса справа от названия.
 *
 * - `null` — точки нет;
 * - `busy-live` — работа идёт и это **подтверждено** живым ходом (мигает);
 * - `attention` — работа стоит и ждёт «Продолжить» (статичная, без мигания);
 * - `approval` — требуется действие человека (права/вопрос) — единственная
 *   мигающая точка «требуется действие»;
 * - `pending` — в очереди есть сообщения (статичная).
 *
 * Правило: точка мигает **только** по живому подтверждённому стриму хода
 * (ADR-118 §1). Серверный `activity: busy`/`retry` без живого подтверждения
 * точки **не даёт** вовсе: у мёртвого/зависшего хода события не приходят, а
 * серверный снимок не меняется — статичная «busy»-точка висела в дереве после
 * окончания работы до перечитывания списка (репорт владельца).
 */
export type SessionDot = null | 'busy-live' | 'attention' | 'approval' | 'pending'

/** Вход модели: сводка DTO сессии + живые счётчики клиента. */
export interface SessionBadgeInput {
  session: Pick<
    SessionData,
    'id' | 'parent_id' | 'todos' | 'status' | 'pending_approvals' | 'activity'
  >
  /** Живое состояние клиента (сторы транспорта/очереди/подтверждений). */
  live: {
    /**
     * Идёт ход — **подтверждённый**: статус сообщения-хода `streaming` **и**
     * отсутствие «тишины» больше порога (ADR-118 §1/§5). Свежесть проверяет
     * вызывающий (`ProjectsTab`: `sessionSilenceMs` ⩽ `STALE_TURN_SILENCE_MS`):
     * модель остаётся чистой функцией без часов и сторов.
     */
    streaming: boolean
    /** Сообщений в очереди сессии. */
    queuePending: number
    /**
     * Обработка очереди стоит (клиентский stall) — ждём решения человека.
     *
     * Учитывается **только вместе с непустой очередью**: флаг липкий (ставится
     * событиями и снимается отдельными событиями), без очереди он не значит
     * ничего и лишь красил бы точку вечно. Авторитетный источник — серверный
     * `status.queue_stopped`.
     */
    queueStalled: boolean
    /** Агент задал вопрос и ждёт ответа (`question`). */
    hasOpenQuestion: boolean
    /** Живых запросов подтверждения прав по сессии. */
    approvalRequests: number
  }
  /**
   * Локальная метка «просмотрено»: ключ увиденного исхода последнего хода
   * (`turnKey(last_turn)`). Совпал с текущим — исход уже прочитан, цвет не
   * нужен. `null`/`undefined` — не просмотрено.
   */
  ackedTurnKey?: string | null
}

/** Результат модели: что рисовать и как подписать для скринридера. */
export interface SessionBadgeState {
  /** Тон цвета названия сессии. */
  labelTone: SessionLabelTone
  /** Точка статуса (или её отсутствие). */
  dot: SessionDot
  /** Ключ локализации для `aria-label`/`title`; пустая строка — подписи нет. */
  ariaKey: string
}

/** Ключи локализации, которые отдаёт модель (`leftPanel.*`). */
const ARIA = {
  approvalNeeded: 'leftPanel.approvalNeeded',
  attentionNeeded: 'leftPanel.attentionNeeded',
  activityStopped: 'leftPanel.activityStopped',
  executionFailed: 'leftPanel.executionFailed',
  streaming: 'leftPanel.streaming',
  workCompleted: 'leftPanel.workCompleted',
  answerReady: 'leftPanel.answerReady',
} as const

/**
 * Есть ли незакрытые пункты todo.
 *
 * Todo считается **открытым** при статусе `pending`/`in_progress`; пустой или
 * отсутствующий список — «дел нет» (условие выполнено). `completed`/`cancelled`
 * закрыты.
 */
function hasOpenTodo(todos: SessionData['todos']): boolean {
  if (!todos || todos.length === 0) return false
  return todos.some((todo) => todo.status === 'pending' || todo.status === 'in_progress')
}

/**
 * Ключ исхода последнего хода — «идентичность записи» для метки «просмотрено».
 *
 * Строится только из серверных данных (`status.last_turn`):
 * `"<outcome>|<at>"`. Сравнение идёт **на равенство ключей**, а не по времени:
 * `Date.now()` клиента расходится с серверным `at` (часы, часовой пояс,
 * кэш ответа), и прежнее сравнение `ackedAt < at` давало ложные «просмотрено»
 * и «не просмотрено». Из-за этого метку нельзя было персистить: сохранённая
 * отметка времени «залипала» и могла навсегда скрыть новую ошибку.
 *
 * `outcome` входит в ключ намеренно: два разных исхода (например, `completed`
 * и `error`) с одинаковым `at` дают разные ключи.
 *
 * `null` — исхода нет (legacy-сессия, ход ни разу не завершался) либо он
 * нечитаем (нет `outcome`): отмечать нечего, красить нечего.
 */
export function turnKey(
  lastTurn: { outcome?: string | null; at?: string | null } | null | undefined,
): string | null {
  if (!lastTurn) return null
  if (typeof lastTurn.outcome !== 'string' || lastTurn.outcome === '') return null
  // `at` может отсутствовать (бэкенд старше поля) — тогда ключ уникален только
  // по исходу: следующий ход с тем же `outcome` без `at` ключ не сменит.
  const at = typeof lastTurn.at === 'string' ? lastTurn.at : ''
  return `${lastTurn.outcome}|${at}`
}

/**
 * Не просмотрен ли исход последнего хода.
 *
 * «Просмотрено» = сохранённый ключ **совпал** с ключом текущего исхода.
 * Нет метки/ключ другой (новый ход) — не просмотрено. Нечитаемый исход
 * (ключа нет) считаем просмотренным: красить по нечитаемым данным хуже, чем
 * не красить вовсе.
 */
function isUnacked(ackedTurnKey: string | null | undefined, currentTurnKey: string | null): boolean {
  if (currentTurnKey === null) return false
  return ackedTurnKey !== currentTurnKey
}

/**
 * Состояние бейджа сессии. Приоритет — сверху вниз, **первое совпадение**
 * выигрывает (порядок важен: действие человека важнее ошибки, ошибка важнее
 * «идёт работа», «идёт работа» важнее «завершено», «завершено» важнее
 * «активность прекратилась, исход не просмотрен»).
 *
 * 1. Требуется действие — подтверждение прав → `caution` + точка `approval`.
 * 2. Требуется действие — вопрос агента → `caution` + точка `approval`.
 * 3. Работа стоит и ждёт «Продолжить» (серверный `queue_stopped`; клиентский
 *    stall — только вместе с непустой очередью) → `caution` + точка
 *    `attention` (статичная: это не «что-то происходит», а «нужен человек»).
 * 4. Критическая ошибка последнего хода, ещё не просмотренная и работа не идёт →
 *    `error`, без точки.
 * 5. Идёт работа (`activity: busy`/`retry` или живой ход) → `neutral`, а точка —
 *    `busy-live` **только** при живом подтверждении стрима хода; иначе точки нет.
 * 6. Завершено (см. «завершённая работа» ниже) → `success`, без точки.
 * 7. Активность была и прекратилась, исход не просмотрен, работа не идёт →
 *    `warning` (жёлтое имя), без точки.
 * 8. Очередь непуста → `neutral` + точка `pending`.
 * 9. Иначе → `neutral`, без точки, без подписи.
 *
 * Мигание — признак **живой** работы. Только живой стрим хода (`live.streaming`,
 * с проверкой свежести на стороне панели: тишина больше `STALE_TURN_SILENCE_MS`
 * — ход не подтверждён) даёт `busy-live`. Серверный `activity: busy` без
 * подтверждения может «залипнуть» (ход умер, а снимок не обновился): рисовать
 * по нему точку (даже статичную) — значит держать индикатор «идёт работа» после
 * окончания работы (репорт владельца). Поэтому у такого состояния точки нет
 * вовсе, а имя красит правило 7.
 *
 * Про жёлтый (`warning`): «активность прекратилась, а исход ты ещё не видел».
 * Покрывает `limit` (дошёл до ограничителя), `stopped`/`cancelled` (остановка) и
 * `completed` с открытыми todo (работа не закрыта). Снимается меткой
 * «просмотрено» (`ackedTurnKey` — её ставит открытие чата сессии) или новым
 * ходом. Работает только на свежем серверном `status.last_turn`: поэтому
 * процессор публикует сводку сессии сразу после снятия хода (иначе метка
 * приходит с задержкой — до следующего перечитывания списка).
 *
 * Про `error`: остаётся красным (приоритет 4) — ошибка не должна выглядеть как
 * «просто остановилось».
 *
 * Про дочерние сессии: `success` и `warning` ставятся только сессии **верхнего
 * уровня** (`parent_id` пуст). Саб-агент завершается десятки раз за ход
 * родителя, и цвет на каждой строке дерева превратил бы индикатор в шум; итог
 * работы ребёнка виден в отчёте родителя (его `last_turn`).
 */
export function sessionBadgeState(input: SessionBadgeInput): SessionBadgeState {
  const { session, live, ackedTurnKey } = input
  // `status` у сессии из стора может отсутствовать, хотя тип DTO его требует:
  // `session.created` из пайплайна публикует частичный payload (`id`/`owner_id`/
  // `user_id`/`project_id`/`name`) и `transportStore` кладёт его в список как
  // есть — первого же рендера дерева на такой сессии хватило бы, чтобы упасть
  // (`Cannot read properties of undefined (reading 'last_turn')`). Частичная
  // сессия = «нет durable-статуса» = нейтраль; тот же приём уже применяется
  // рядом (`useNotification` читает `session.status?.queue_stopped`).
  const status = session.status ?? { blocked: null }
  const lastTurn = status.last_turn ?? null
  // Ключ текущего исхода: сравнивается с локальной меткой «просмотрено» на
  // равенство (см. `turnKey` — почему не сравнение по времени).
  const currentTurnKey = turnKey(lastTurn)

  // «Работа идёт»: живой стрим хода (**подтверждённая** работа) или серверный
  // статус активности (работа «по словам сервера»). В правиле 4 идущей работой
  // считается только `busy` (`retry` — ход уже оборван сбоем, процессор ждёт
  // backoff, поэтому красный тон честен); в правиле 5 `retry` входит в «идёт
  // работа» — процессор действительно работает.
  const liveStreaming = live.streaming
  const turnRunning = liveStreaming || session.activity?.type === 'busy'
  const working = turnRunning || session.activity?.type === 'retry'

  // 1. Подтверждение прав: ход человека заблокирован, нужен ответ. Два
  //    источника — живой стор и DTO-счётчик (после перезагрузки страницы живого
  //    стора нет).
  if (live.approvalRequests > 0 || (session.pending_approvals ?? 0) > 0) {
    return { labelTone: 'caution', dot: 'approval', ariaKey: ARIA.approvalNeeded }
  }

  // 2. Агент задал вопрос и ждёт ответа — то же «требуется действие».
  if (live.hasOpenQuestion) {
    return { labelTone: 'caution', dot: 'approval', ariaKey: ARIA.approvalNeeded }
  }

  // 3. Обработка очереди остановлена (Stop/stall) — ждём «Продолжить».
  //    Источник — **серверный** `status.queue_stopped`: клиентский `queueStalled`
  //    липкий (ставится `queue.stalled`/`questionasked`, снимается отдельными
  //    событиями) и без непустой очереди давно ничего не значит — иначе он
  //    красит и моргает вечно при пустой очереди. Вместе с очередью он полезен:
  //    серверный флаг мог ещё не догнать событие.
  if (status.queue_stopped || (live.queueStalled && live.queuePending > 0)) {
    return { labelTone: 'caution', dot: 'attention', ariaKey: ARIA.attentionNeeded }
  }

  // 4. Критическая ошибка последнего хода: durable-запись есть, она ещё не
  //    просмотрена и работа не идёт. Точки нет — это не «что-то происходит», а
  //    «требуется вмешательство».
  if (lastTurn?.outcome === 'error' && isUnacked(ackedTurnKey, currentTurnKey) && !turnRunning) {
    return { labelTone: 'error', dot: null, ariaKey: ARIA.executionFailed }
  }

  // 5. Идёт работа — цвет нейтральный (точка показывает процесс, не тревогу).
  //    Мигает только подтверждённая живым стримом работа: серверный `busy` без
  //    подтверждения точки не даёт вовсе (см. описание приоритетов) — статичная
  //    точка «зависала» после окончания работы.
  if (working) {
    return liveStreaming
      ? { labelTone: 'neutral', dot: 'busy-live', ariaKey: ARIA.streaming }
      : { labelTone: 'neutral', dot: null, ariaKey: ARIA.streaming }
  }

  // 6. Работа завершена: ход успешен, сессия верхнего уровня, очередь и
  //    подтверждения пусты, открытых todo нет, исход ещё не просмотрен.
  //    Заголовок — «работы завершены», дело закрыто. Условия по очереди/
  //    подтверждениям/вопросу дублируют правила 1–2 и 8 — намеренно: зелёный
  //    ставится только при полной уверенности, что работы действительно нет.
  if (
    lastTurn?.outcome === 'completed' &&
    !session.parent_id &&
    !status.queue_stopped &&
    live.queuePending === 0 &&
    live.approvalRequests === 0 &&
    !live.hasOpenQuestion &&
    !hasOpenTodo(session.todos) &&
    isUnacked(ackedTurnKey, currentTurnKey)
  ) {
    return { labelTone: 'success', dot: null, ariaKey: ARIA.workCompleted }
  }

  // 7. Активность была и прекратилась, а исход ещё не просмотрен → жёлтое имя,
  //    без точки (точка — про «что-то происходит», а здесь уже ничего не идёт).
  //    Покрывает `limit`/`stopped`/`cancelled` и `completed` с открытыми todo
  //    (зелёный выше срабатывает раньше — только для закрытой работы); `error`
  //    перехвачен красным правилом 4.
  //
  //    Условия по дочерним сессиям и остановке очереди — как у зелёного:
  //    саб-агент не красится, а «работа стоит, нужен Продолжить» важнее (правило
  //    3). Непустая очередь тоже исключает жёлтый: работа продолжится, и
  //    `pending`-точка информативнее.
  if (
    lastTurn !== null &&
    isUnacked(ackedTurnKey, currentTurnKey) &&
    !session.parent_id &&
    !status.queue_stopped &&
    live.queuePending === 0 &&
    !live.hasOpenQuestion
  ) {
    return { labelTone: 'warning', dot: null, ariaKey: ARIA.activityStopped }
  }

  // 8. В очереди есть сообщения — точка «ответ ждёт обработки».
  if (live.queuePending > 0) {
    return { labelTone: 'neutral', dot: 'pending', ariaKey: ARIA.answerReady }
  }

  // 9. Обычная сессия без особенностей.
  return { labelTone: 'neutral', dot: null, ariaKey: '' }
}
