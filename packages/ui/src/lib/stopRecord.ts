/**
 * ADR-150 × ADR-149: **чтение durable-записи остановки хода** — одно место на
 * весь UI.
 *
 * Правило, которое здесь живёт: **помеченная остановка не является ошибкой**.
 *
 * Ядро, продолжив ход автоматически после рестарта инстанса, ставит на запись
 * остановки `metadata.superseded_by_resume: true` (`markLastStopRecordSuperseded`,
 * единый шов `packages/core/src/sessions/restart-resume.ts`). Запись остаётся
 * durable-фактом (ход действительно был прерван, ADR-150), но финальной ошибкой
 * уже не является: в ленте это компактная info-строка, кнопки «Продолжить» нет,
 * сессия не красится как сбойная.
 *
 * Почему правило вынесено: раньше метку читал только `ChatMessage` (свой
 * `if` на `metadata.superseded_by_resume`), а `ChatTab.lastSessionError`
 * (источник плашки `SubagentResumeBar`) её не смотрел вовсе — то, что «всё
 * работает», держалось на совпадении («последним в истории идёт
 * `restart_resumed`»), а не на контракте. Помеченная запись, оказавшись
 * последней, вернула бы кнопку продолжения поверх уже идущего хода
 * (`409 LOCKED`) и красную плашку после успешного автопродолжения.
 *
 * Перепись (`packages/backend/src/app/restart-resume-census.test.ts`) держит
 * границу: сравнение `superseded_by_resume` встречается ровно в этом модуле.
 */

/** Маркер служебной записи остановки (`metadata.type`, паритет с ядром). */
export const STOP_RECORD_TYPE = 'execution_stopped'

/**
 * Минимум полей сообщения для распознавания записи остановки.
 *
 * Структурный тип, а не `MessageData`: хелпер читают и компоненты ленты, и
 * сводки (`ChatTab`), и тестам достаточно объекта-фикстуры.
 */
export interface StopRecordView {
  role?: string
  content?: string
  metadata?: Record<string, unknown> | null
}

/**
 * Durable-запись остановки хода (`metadata.type === 'execution_stopped'`).
 *
 * Маркер авторитетен: ядро ставит его единственным писателем
 * (`core/src/engine/stop-record.ts`), фоллбек по телу конверта нужен только
 * рендеру ленты (`ChatMessage`) — там он и остаётся.
 */
export function isStopRecord(message: StopRecordView | null | undefined): boolean {
  return message?.metadata?.type === STOP_RECORD_TYPE
}

/**
 * Остановка, которую продолжение хода сделало неактуальной
 * (`metadata.superseded_by_resume`, ADR-149 × ADR-150).
 *
 * Такая запись **не** является ошибкой: ход уже идёт дальше, причина —
 * историческая справка. Все потребители (лента, плашка «Продолжить», признак
 * «сессия в ошибке») обязаны спрашивать это здесь, а не сравнивать метку сами.
 */
export function isSupersededStopRecord(message: StopRecordView | null | undefined): boolean {
  return isStopRecord(message) && message?.metadata?.superseded_by_resume === true
}
