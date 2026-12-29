import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { QuestionItem, QuestionRecord } from '@itphx/synth-shared/types'
import { Icon } from '../icon/Icon'
import { useI18n } from '@/lib/i18n'
import { useNotification } from '@/hooks/useNotification'
import { synthApi } from '@/lib/api/synthApi'
import { restorePendingQuestions } from '@/lib/pendingRestore'
import { useQuestionStore, pendingFor, type QuestionDraft } from '@/stores/questionStore'
import { formatRemaining } from '@/lib/formatDuration'
import { isEditableEventTarget, isImeEvent, matchShortcut } from '@/lib/shortcuts'
import { cn } from '@/lib/utils'
import { isArchived } from '@/lib/archive'
import { useSessionsStore } from '@/stores/sessionsStore'

interface QuestionDockProps {
  sessionId: string
}

/**
 * Док вопросов агента над полем ввода (этап 1 roadmap 0.13 — блок 1.3).
 *
 * Показывает запись вопроса сессии со статусом `pending`: текст вопроса,
 * варианты ответа (радио/чекбоксы), «свой ответ» и кнопки «Ответить»/«Отменить».
 * Восстановление после перезагрузки — `GET /sessions/:id/questions?status=pending`;
 * live-обновление — события `user_question.*` (диспетчер `stores/transport/dispatcher/`).
 *
 * Сворачивание (`collapsed`): в шапке шеврон, свёрнутый вид — подпись
 * «Вопрос N из M», бейдж «отвечено K/M» и превью текста вопроса; варианты,
 * ввод и кнопки навигации скрыты (`hidden` + `aria-hidden` + `inert`).
 * Точки-сегменты остаются доступными — по ним переключают вопрос, и
 * сворачивание при этом не сбрасывается (сбрасывается только на новой
 * записи, `record.id`).
 *
 * Навигация по вопросам — точки-сегменты (вместо текста «1 из N») плюс
 * «Назад»/«Далее». Перед отправкой ответов — шаг проверки (`reviewing`):
 * список «вопрос → ответ», «Изменить» возврат к вопросу, «Отправить»
 * вызывает `answer` (активна, когда отвечены все вопросы).
 *
 * Набранные ответы живут в сторе (`questionStore.drafts`, ключ
 * `${sessionId}:${recordId}`): инстанс дока переживает смену сессии
 * (`CenterPanel` рендерит `<ChatTab>` без key), а сам док размонтирован при
 * развёрнутом композере, при закрытии вкладки и reload страницы. Черновик
 * в сторе переживает размонтирование и переключение вкладок (не reload) и
 * привязан к сессии — ответы сессии A не «переезжают» в док сессии B.
 */
export function QuestionDock({ sessionId }: QuestionDockProps) {
  const { t } = useI18n()
  const { notify } = useNotification()
  const records = useQuestionStore((s) => s.bySession[sessionId])
  /**
   * PROP-154: архивная сессия — только чтение: док не показывается (ответ и
   * отмена ушли бы в `409 SESSION_ARCHIVED`), а хендлеры гасятся guard'ом —
   * страховка на случай иной точки монтирования.
   */
  const sessionArchived = useSessionsStore((s) => isArchived(s.sessions.find((x) => x.id === sessionId)))

  const pending = useMemo(
    () => pendingFor(sessionId, records),
    [sessionId, records],
  )
  const record: QuestionRecord | undefined = pending[0]
  const recordId = record?.id

  /**
   * Набранные ответы дока живут в сторе (`drafts`, ключ `${sessionId}:${recordId}`),
   * а не в useState инстанса: тот же инстанс переживает смену сессии (CenterPanel
   * рендерит <ChatTab> без key), а сам док размонтирован при развёрнутом композере,
   * при закрытии вкладки и reload страницы. Черновик в сторе переживает
   * размонтирование и переключение вкладок (не reload) и привязан к сессии —
   * ответы сессии A не «переезжают» в док сессии B.
   */
  const draftKey = recordId ? `${sessionId}:${recordId}` : ''
  const draft = useQuestionStore((s) => (draftKey ? s.drafts[draftKey] : undefined))

  const step = draft?.step ?? 0
  const selected = draft?.selected ?? {}
  const custom = draft?.custom ?? {}
  const customOpen = draft?.customOpen ?? {}
  const [busy, setBusy] = useState(false)
  /** Свёрнут ли док (шапка с превью вместо полного шага). */
  const collapsed = draft?.collapsed ?? false
  /** Текущий шаг дока: ответы или итоговая проверка. */
  const phase = draft?.phase ?? 'answer'
  /**
   * Была ли попытка продолжить/отправить, не ответив на все вопросы.
   * Подсказку «Ответьте на каждый вопрос» показываем только после неё:
   * при первом показе вопроса это читается как ошибка под кнопками.
   */
  const attempted = draft?.attempted ?? false
  /** Текущее время — основа обратного отсчёта до истечения вопроса. */
  const [now, setNow] = useState(() => Date.now())

  /** Срок ожидания ответа (ISO-8601) — без таймаута поля нет. */
  const expiresAt = record?.expiresAt

  /**
   * Записать черновик дока в стор. Все мутации состояния дока (выбор, текст,
   * шаг, фаза, сворачивание, попытка) идут через него — черновик всегда актуален.
   */
  const writeDraft = useCallback(
    (next: (current: QuestionDraft) => QuestionDraft) => {
      if (!recordId) return
      const current = useQuestionStore.getState().getDraft(sessionId, recordId) ?? {
        step: 0,
        selected: {},
        custom: {},
        customOpen: {},
        phase: 'answer',
        collapsed: false,
        attempted: false,
      }
      useQuestionStore.getState().saveDraft(sessionId, recordId, next(current))
    },
    [sessionId, recordId],
  )

  // Восстановление после перезагрузки: pending-вопросы сессии с сервера.
  // Ошибка загрузки — тихая (событие/следующая попытка покажут вопрос).
  // Основная точка восстановления — `ChatTab` (смонтирован всегда, в отличие
  // от дока): док размонтирован при развёрнутом композере, и запрос не должен
  // «теряться» только из-за этого.
  useEffect(() => {
    void restorePendingQuestions(sessionId)
  }, [sessionId])

  // Новая запись — у неё нет черновика, поэтому док читает дефолты (шаг 0,
  // пустые ответы, развёрнут, шаг ответов): прежние ответы не переносятся.
  // Черновик прежней записи остаётся в сторе — возврат к ней их восстанавливает.
  // `busy` сбрасываем: запрос мог оборваться вместе с исчезновением записи.
  useEffect(() => {
    setBusy(false)
  }, [recordId])

  // Обратный отсчёт до истечения вопроса: тик раз в секунду. Без срока
  // ожидания (таймаут не задан) таймера нет. Отвеченный/отменённый вопрос
  // уходит из `pending` — вместе с записью исчезает и таймер; по истечении
  // срока сервер сам снимает вопрос (причина `timeout`).
  useEffect(() => {
    if (!expiresAt) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [recordId, expiresAt])

  const questions: QuestionItem[] = record?.questions ?? []
  const total = questions.length
  const current = questions[step]
  /** Текст «своего ответа» текущего шага. */
  const customText = custom[step] ?? ''
  /** Раскрыто ли поле «свой ответ» на текущем шаге. */
  const customVisible = customOpen[step] ?? false

  /** Ответ на вопрос по индексу: выбранные значения + свой ответ. */
  const answerFor = useCallback(
    (index: number): string[] => {
      const values = selected[index] ?? []
      const text = (custom[index] ?? '').trim()
      if (!text) return values
      const item = questions[index]
      // Одиночный выбор: свой ответ заменяет вариант; множественный — дополняет.
      return item?.multiple ? [...values, text] : [text]
    },
    [selected, custom, questions],
  )

  /** Сколько вопросов уже отвечено. */
  const answeredCount = useMemo(
    () => questions.reduce((count, _, index) => count + (answerFor(index).length > 0 ? 1 : 0), 0),
    [questions, answerFor],
  )

  const allAnswered = total > 0 && answeredCount === total

  /** Отвечен ли текущий вопрос: как только да — подсказка-причина не нужна. */
  const currentStepAnswered = answerFor(step).length > 0
  useEffect(() => {
    if (currentStepAnswered) writeDraft((draft) => ({ ...draft, attempted: false }))
  }, [currentStepAnswered, writeDraft])

  const toggleOption = (index: number, value: string, multiple: boolean) => {
    writeDraft((draft) => {
      const currentValues = draft.selected[index] ?? []
      const selected = { ...draft.selected }
      if (!multiple) {
        selected[index] = currentValues.includes(value) ? [] : [value]
      } else {
        selected[index] = currentValues.includes(value)
          ? currentValues.filter((v) => v !== value)
          : [...currentValues, value]
      }
      const next: QuestionDraft = { ...draft, selected }
      // Свой ответ снимает выбор варианта (для одиночного вопроса).
      if (!multiple && (draft.custom[index] ?? '').trim()) {
        next.custom = { ...draft.custom, [index]: '' }
      }
      return next
    })
  }

  const handleCustomChange = (index: number, value: string, multiple: boolean) => {
    writeDraft((draft) => {
      const next: QuestionDraft = { ...draft, custom: { ...draft.custom, [index]: value } }
      if (value.trim() && !multiple) {
        next.selected = { ...draft.selected, [index]: [] }
      }
      return next
    })
  }

  const handleSubmit = useCallback(async () => {
    if (sessionArchived) return
    if (!record || busy || !allAnswered) return
    const payload = questions.map((_, index) => answerFor(index))
    setBusy(true)
    try {
      await synthApi.answer(sessionId, record.id, payload)
      useQuestionStore.getState().clearDraft(sessionId, record.id)
      useQuestionStore.getState().remove(sessionId, record.id)
    } catch {
      notify({
        text: t('question.dock.failed'),
        type: 'error',
        category: 'error',
        sessionId,
      })
    } finally {
      setBusy(false)
    }
  }, [record, busy, allAnswered, questions, answerFor, sessionId, notify, t, sessionArchived])

  const handleCancel = useCallback(async () => {
    if (sessionArchived) return
    if (!record || busy) return
    setBusy(true)
    try {
      await synthApi.cancel(sessionId, record.id, 'user')
      useQuestionStore.getState().clearDraft(sessionId, record.id)
      useQuestionStore.getState().remove(sessionId, record.id)
      notify({
        text: t('question.dock.cancelled'),
        type: 'info',
        category: 'system',
        sessionId,
      })
    } catch {
      notify({
        text: t('question.dock.failed'),
        type: 'error',
        category: 'error',
        sessionId,
      })
    } finally {
      setBusy(false)
    }
  }, [record, busy, sessionId, notify, t, sessionArchived])

  /**
   * Переход к другому вопросу (точки/«Назад»/«Изменить») сбрасывает «попытку»:
   * подсказка-причина не должна висеть при обычной навигации.
   */
  const goToStep = useCallback(
    (next: number) => {
      writeDraft((draft) => ({ ...draft, step: next, attempted: false }))
    },
    [writeDraft],
  )

  /**
   * Открыть шаг итоговой проверки (перед отправкой ответов). Без ответов
   * переходим как раньше, но фиксируем попытку — причина недоступной
   * кнопки «Отправить» будет видна.
   */
  const openReview = useCallback(() => {
    writeDraft((draft) => ({ ...draft, phase: 'reviewing', attempted: !allAnswered ? true : draft.attempted }))
  }, [allAnswered, writeDraft])

  /** «Далее»: переходим даже без ответа, но фиксируем попытку (показываем причину). */
  const handleNext = useCallback(() => {
    writeDraft((draft) => ({
      ...draft,
      step: Math.min(total - 1, draft.step + 1),
      attempted: !allAnswered ? true : draft.attempted,
    }))
  }, [allAnswered, total, writeDraft])

  /**
   * Основное действие текущего шага.
   *
   * На шаге проверки — отправка; на шаге ответов — отправка (одиночный
   * вопрос) или переход к проверке (несколько вопросов).
   */
  const handlePrimary = useCallback(async () => {
    if (phase === 'reviewing' || total === 1) {
      // Ctrl/Cmd+Enter без ответа — тоже попытка (кнопка может быть disabled).
      if (!allAnswered) writeDraft((draft) => ({ ...draft, attempted: true }))
      await handleSubmit()
      return
    }
    openReview()
  }, [phase, total, allAnswered, handleSubmit, openReview, writeDraft])

  // Горячие клавиши работают по актуальным обработчикам ( refs ).
  const submitRef = useRef(handleSubmit)
  const cancelRef = useRef(handleCancel)
  const primaryRef = useRef(handlePrimary)
  submitRef.current = handleSubmit
  cancelRef.current = handleCancel
  primaryRef.current = handlePrimary

  /** Корень дока: по нему определяется, что `mod+enter` нажат внутри дока. */
  const dockRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!record) return
    const onKeyDown = (event: KeyboardEvent) => {
      // IME-композиция (китайский/японский/корейский ввод): Enter завершает
      // композицию, а не отправляет ответ / не отменяет вопрос.
      if (isImeEvent(event)) return
      const active = document.activeElement
      const targetNode = event.target instanceof Node ? event.target : null
      const inDock =
        (targetNode !== null && dockRef.current?.contains(targetNode) === true) ||
        (active !== null && dockRef.current?.contains(active) === true)
      if (matchShortcut(event, 'mod+enter')) {
        // Чужое поле ввода (например композер чата) — `mod+enter` не наш:
        // набранное там не должно улетать в ответ на вопрос (PROP-167 §0.4).
        if (
          !inDock &&
          (isEditableEventTarget(event.target) || isEditableEventTarget(active))
        ) {
          return
        }
        event.preventDefault()
        void primaryRef.current()
        return
      }
      if (matchShortcut(event, 'escape')) {
        // В поле ввода Esc не перехватываем — пользователь может печатать.
        if (isEditableEventTarget(event.target) || isEditableEventTarget(active)) return
        event.preventDefault()
        void cancelRef.current()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [record])

  /**
   * Поле «свой ответ» — многострочное: авто-рост под содержимое
   * (по образцу композера чата, `ChatInput.autoResize`).
   */
  const customRef = useRef<HTMLTextAreaElement | null>(null)
  const autoResizeCustom = useCallback(() => {
    const el = customRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`
  }, [])

  useEffect(() => {
    autoResizeCustom()
  }, [customText, step, customVisible, autoResizeCustom])

  if (!record || !current) return null
  // PROP-154: в архивной сессии вопрос не показывается — ответить нельзя.
  if (sessionArchived) return null

  const selectedValues = selected[step] ?? []

  /** Текст ответа для шага проверки: label варианта, иначе сам ответ. */
  const answerText = (index: number): string => {
    const values = answerFor(index)
    if (values.length === 0) return t('question.dock.review.unanswered')
    return values
      .map((value) => questions[index]?.options.find((o) => o.value === value)?.label ?? value)
      .join(', ')
  }

  const progressLabel = t('question.dock.progress', { current: step + 1, total })
  const headerLabel =
    phase === 'reviewing'
      ? t('question.dock.review.title')
      : collapsed
        ? t('question.dock.collapsedTitle', { current: step + 1, total })
        : t('question.dock.title')

  /**
   * Остаток до истечения вопроса («01:30») — `null`, если срок не задан.
   * Истёкший отсчёт не уходит в минус: показываем «00:00» (вопрос снимет
   * сервер, запись уйдёт из `pending` по событию).
   */
  const remainingLabel = expiresAt
    ? formatRemaining(new Date(expiresAt).getTime() - now)
    : null

  const primaryButtonClass =
    'flex items-center gap-1.5 rounded px-2.5 py-1 text-[0.6875rem] font-medium bg-primary/15 text-primary hover:bg-primary/25 transition-colors disabled:opacity-40 disabled:hover:bg-primary/15'

  return (
    // Вертикальные зазоры задаёт контейнер ритма композерной зоны
    // (`SessionComposer`, `flex flex-col gap-2`): собственных `mt-*`/`mb-*`
    // у дока нет — зазор с соседними плашками (очередь/подтверждение/ошибка)
    // ровно один `gap`, без удвоения.
    <div
      ref={dockRef}
      className="question-dock shrink-0 mx-auto w-4/5 rounded-lg border border-primary/30 bg-primary/5"
      data-question-dock="true"
    >
      <div className="flex items-center gap-2 px-3 py-1.5">
        <Icon name="question" className="size-3.5 text-primary shrink-0" />
        <span className="min-w-0 flex-1 truncate text-xs text-foreground/90">{headerLabel}</span>
        {remainingLabel !== null && (
          <span
            data-question-timer="true"
            className="flex shrink-0 items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-[0.625rem] tabular-nums text-primary"
            aria-label={t('question.dock.timeLeftAria', { time: remainingLabel })}
            title={t('question.dock.timeLeft', { time: remainingLabel })}
          >
            <Icon name="time" className="size-3 shrink-0" />
            {remainingLabel}
          </span>
        )}
        {phase === 'answer' && total > 1 && (
          <div
            role="group"
            aria-label={progressLabel}
            title={progressLabel}
            data-question-dots="true"
            className="flex shrink-0 flex-wrap items-center justify-end gap-0.5"
          >
            {questions.map((_, index) => {
              const isActive = index === step
              const isAnswered = answerFor(index).length > 0
              return (
                <button
                  key={index}
                  type="button"
                  data-question-dot={index}
                  aria-label={t('question.dock.dots.aria', { n: index + 1 })}
                  aria-current={isActive ? 'step' : undefined}
                  onClick={() => goToStep(index)}
                  className="flex h-5 w-5 items-center justify-center rounded transition-colors hover:bg-interactive-hover"
                >
                  <span
                    className={cn(
                      'block h-1 rounded-full transition-all',
                      isActive
                        ? 'w-4 bg-primary'
                        : isAnswered
                          ? 'w-2.5 bg-primary/60'
                          : 'w-2.5 bg-muted-foreground/40',
                    )}
                  />
                </button>
              )
            })}
          </div>
        )}
        <button
          type="button"
          data-question-collapse="true"
          aria-expanded={!collapsed}
          aria-label={collapsed ? t('question.dock.expand') : t('question.dock.collapse')}
          title={collapsed ? t('question.dock.expand') : t('question.dock.collapse')}
          onClick={() => writeDraft((draft) => ({ ...draft, collapsed: !draft.collapsed }))}
          className="flex size-7 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
        >
          <Icon name={collapsed ? 'arrow-up-s' : 'arrow-down-s'} className="size-4" />
        </button>
      </div>

      {collapsed && (
        <div
          data-question-collapsed="true"
          className="space-y-1.5 border-t border-primary/15 px-3 pb-2 pt-2"
        >
          {phase === 'reviewing' ? (
            <div className="text-xs text-foreground/90 break-words">
              {t('question.dock.review.collapsed', { answered: answeredCount, total })}
            </div>
          ) : (
            <div className="min-w-0">
              <div className="text-xs font-medium text-foreground break-words">{current.header}</div>
              <div className="line-clamp-3 text-xs text-muted-foreground whitespace-pre-wrap break-words">
                {current.question}
              </div>
            </div>
          )}
          <div className="flex items-center gap-2">
            {phase === 'answer' && (
              <span
                className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[0.625rem] text-primary tabular-nums"
                data-question-answered="true"
              >
                {t('question.dock.collapsedSummary', { answered: answeredCount, total })}
              </span>
            )}
            <button
              type="button"
              onClick={() => writeDraft((draft) => ({ ...draft, collapsed: false }))}
              className="ml-auto flex shrink-0 items-center gap-1.5 rounded px-1.5 py-1 text-[0.6875rem] text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
            >
              <Icon name="arrow-up-s" className="size-3 shrink-0" />
              {t('question.dock.expand')}
            </button>
          </div>
        </div>
      )}

      <div
        data-question-body="true"
        hidden={collapsed}
        aria-hidden={collapsed ? true : undefined}
        inert={collapsed ? true : undefined}
        className="space-y-2 border-t border-primary/15 px-3 pb-2 pt-2"
      >
        {phase === 'reviewing' ? (
          <>
            <div className="space-y-1.5" data-question-review="true">
              <ul className="space-y-1">
                {questions.map((item, index) => (
                  <li
                    key={index}
                    className="flex items-start gap-2 rounded border border-border/40 px-2 py-1.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-medium text-foreground break-words">
                        {item.header}
                      </div>
                      <div className="text-xs text-muted-foreground whitespace-pre-wrap break-words">
                        {answerText(index)}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => writeDraft((draft) => ({ ...draft, step: index, phase: 'answer', attempted: false }))}
                      className="shrink-0 rounded px-1.5 py-1 text-[0.6875rem] text-primary transition-colors hover:bg-primary/10"
                    >
                      {t('question.dock.review.edit')}
                    </button>
                  </li>
                ))}
              </ul>
            </div>

            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                onClick={() => writeDraft((draft) => ({ ...draft, step: total - 1, phase: 'answer', attempted: false }))}
                disabled={busy}
                className="rounded px-2 py-1 text-[0.6875rem] text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground disabled:opacity-40"
              >
                {t('question.dock.review.back')}
              </button>

              <div className="ml-auto flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => void handleCancel()}
                  disabled={busy}
                  className="rounded px-2 py-1 text-[0.6875rem] text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-40"
                >
                  {t('question.dock.cancel')}
                </button>
                <button
                  type="button"
                  onClick={() => void handleSubmit()}
                  disabled={!allAnswered || busy}
                  className={primaryButtonClass}
                >
                  {busy && <Icon name="loader-2" className="size-3 animate-spin" />}
                  {t('question.dock.review.submit')}
                </button>
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="min-w-0">
              <div className="text-xs font-medium text-foreground break-words">{current.header}</div>
              <div className="text-xs text-muted-foreground whitespace-pre-wrap break-words">
                {current.question}
              </div>
            </div>

            {current.options.length > 0 && (
              <div className="space-y-1">
                {current.options.map((option) => {
                  const checked = selectedValues.includes(option.value)
                  return (
                    <label
                      key={option.value}
                      className={cn(
                        'flex items-start gap-2 rounded px-2 py-1.5 cursor-pointer border transition-colors',
                        checked
                          ? 'border-primary/40 bg-primary/10'
                          : 'border-border/40 hover:bg-interactive-hover',
                      )}
                    >
                      <input
                        type={current.multiple ? 'checkbox' : 'radio'}
                        name={`question-option-${record.id}-${step}`}
                        checked={checked}
                        onChange={() => toggleOption(step, option.value, !!current.multiple)}
                        className="mt-0.5 shrink-0 accent-[var(--primary)]"
                      />
                      <span className="min-w-0">
                        <span className={cn('block text-xs break-words', checked ? 'text-foreground' : 'text-foreground/85')}>
                          {option.label}
                        </span>
                        {option.description && (
                          <span className="block text-[0.625rem] text-muted-foreground break-words">
                            {option.description}
                          </span>
                        )}
                      </span>
                    </label>
                  )
                })}
              </div>
            )}

            {current.multiple && (
              <div className="text-[0.625rem] text-muted-foreground">{t('question.dock.multipleHint')}</div>
            )}

            <div className="space-y-1">
              <button
                type="button"
                onClick={() => writeDraft((draft) => ({ ...draft, customOpen: { ...draft.customOpen, [step]: !customVisible } }))}
                className="flex items-center gap-1.5 rounded px-1.5 py-1 text-[0.6875rem] text-muted-foreground hover:text-foreground hover:bg-interactive-hover transition-colors"
              >
                <Icon name={customVisible ? 'arrow-down-s' : 'arrow-right-s'} className="size-3 shrink-0" />
                {t('question.dock.custom')}
              </button>
              {customVisible && (
                <textarea
                  ref={customRef}
                  rows={2}
                  value={customText}
                  onChange={(e) => handleCustomChange(step, e.target.value, !!current.multiple)}
                  placeholder={t('question.dock.customPlaceholder')}
                  className="w-full min-h-[1.25rem] resize-none rounded border border-border/60 bg-surface-card px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground outline-none focus:border-primary/50"
                />
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1">
              {total > 1 && (
                <button
                  type="button"
                  onClick={() => goToStep(Math.max(0, step - 1))}
                  disabled={step === 0 || busy}
                  className="rounded px-2 py-1 text-[0.6875rem] text-muted-foreground hover:text-foreground hover:bg-interactive-hover transition-colors disabled:opacity-40 disabled:hover:bg-transparent"
                >
                  {t('question.dock.prev')}
                </button>
              )}

              <div className="ml-auto flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => void handleCancel()}
                  disabled={busy}
                  className="rounded px-2 py-1 text-[0.6875rem] text-destructive hover:bg-destructive/10 transition-colors disabled:opacity-40"
                >
                  {t('question.dock.cancel')}
                </button>
                {total === 1 ? (
                  <button
                    type="button"
                    onClick={() => void handleSubmit()}
                    disabled={!allAnswered || busy}
                    title={!allAnswered ? t('question.dock.required') : undefined}
                    className={primaryButtonClass}
                  >
                    {busy && <Icon name="loader-2" className="size-3 animate-spin" />}
                    {t('question.dock.submit')}
                  </button>
                ) : step < total - 1 ? (
                  <button
                    type="button"
                    onClick={handleNext}
                    disabled={busy}
                    title={!allAnswered ? t('question.dock.required') : undefined}
                    className={primaryButtonClass}
                  >
                    {t('question.dock.next')}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={openReview}
                    disabled={busy}
                    title={!allAnswered ? t('question.dock.required') : undefined}
                    className={primaryButtonClass}
                  >
                    {t('question.dock.review.open')}
                  </button>
                )}
              </div>
            </div>
          </>
        )}

        {/* Причина недоступного основного действия — только после попытки
            продолжить/отправить без ответов: при первом показе вопроса это
            читается как ошибка под кнопками (вопрос один — «Ответить» просто
            disabled). */}
        {attempted && !allAnswered && (
          <div
            className="text-[0.625rem] text-muted-foreground"
            data-question-required="true"
          >
            {t('question.dock.required')}
          </div>
        )}
      </div>
    </div>
  )
}
