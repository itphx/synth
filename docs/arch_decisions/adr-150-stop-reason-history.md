# ADR-150: Причина остановки хода — durable запись `execution_stopped` в истории

> **Статус:** ✅ Реализовано
> **Дата:** 2026-11-26 (решение — 2026-11-18, уточнение подачи — 2026-11-20)
> **Источник:** PROP-143 (причина остановки хода в истории; файл удалён)
> **Связано:** [ADR-041](./adr-041-llm-error-taxonomy.md) (таксономия ошибок), [ADR-036](./adr-036-llm-gateway.md) (обфускация), [ADR-092](./adr-092-instance-lifecycle-maintenance.md) (рестарт), [ADR-111](./adr-111-background-subagent-sessions.md) / [ADR-113](./adr-113-background-processes.md) (фоновые прогоны), [ADR-118](./adr-118-message-stream-v2.md) (turn/step, `message.added`), [ADR-126](./adr-126-input-surface-commands-mentions-snippets.md) §14 (единый системный блок), [ADR-149](./adr-149-subagent-control-auto-recovery.md) (восстановление прогонов пишет ту же запись).

## Контекст

Причина терминальной остановки хода не была durable: в основной сессии — только временная плашка
`StreamErrorPanel` по `stream.error` и `metadata.last_error`, который стирался при успешном ходе; у
саб-агента — свободный текст в `role: 'error'`; лимит шага, бюджет контекста и рестарт в историю не
попадали вообще, а «Стоп» пользователя был неотличим от остановки родителем. После resume/перезагрузки
след причины исчезал — ни человек, ни модель не знали, почему ход оборвался.

## Решение

Одна **durable запись на терминальный переход**: служебное сообщение `role: 'user'`,
`author: 'System'`, `metadata.type = 'execution_stopped'`, в тексте — машиночитаемый конверт
`<execution_stopped reason="…" error_type="…" retryable="…" attempts="…" limit="…">` + тело (текст
провайдера после `sanitizeProviderErrorBody`, иначе локализованный текст по причине). Причины:
`provider_error`, `steps_limit`, `context_budget`, `stopped_by_user`, `denied`, `empty`, `output_limit`,
`internal`, `restart`, `orphaned`, **`budget_exhausted`** (ADR-157: исчерпан бюджет стоимости/токенов —
ход доигран, но новые не стартуют; метаданные `budgetScope`/`budgetPeriod`/`budgetUsed`/`budgetCurrency`/
`limit`).

Правила: **идемпотентность** по `turn_id`/`dedupeKey` (повторный терминальный статус того же хода
второй записи не добавляет); запись только после исчерпания ретраев или при unrecoverable —
recoverable-попытки по-прежнему дают лишь `stream.retry`; тело обфусцируется
(`obfuscateUserMessageForHistory`, ADR-036) — провайдерский текст может нести ключи и URL; новых
событий нет — публикуется обычный `message.added` (инвариант 27). `hasStopRecord` — точный поиск по
ключу дедупликации.

**Точки записи:** `engine/orchestrator/errors.ts` (`handleLlmFailure` — ошибка провайдера, «Стоп»,
отказ прав), `orchestrator/phases/process-finalize.ts` (финализация хода, в т.ч. бюджет контекста),
`engine/orchestrator.ts` (терминальный исход прогона), `engine/tools/task/run-cycle.ts` (цикл
саб-агента: вместо `role: 'error'`; шаг-лимит с `report_delivered`, пустой финал, отказ, «Стоп»),
`engine/background/lost-records.ts` (`restart`/`orphaned` — потерянный прогон виден владельцу),
boot-контур `server/app/deps.ts` + `backend/app/deps.ts` (отказ автовосстановления по бюджету, ADR-149).

**Таксономия:** в `classifyLlmError` добавлен `quota_exceeded` (`insufficient_quota`,
`exceeded your current quota`, billing) и внесён в unrecoverable — раньше квота попадала в `unknown`
и ретраилась впустую.

**UI.** Единая таблица причин `packages/ui/src/lib/stopReason.ts` — `{labelKey, severity, resumable,
showProviderBody}` — единственный источник для ленты и плашек. Отличие от исходной формулировки
предложения (одна красная плашка на все причины) — решение владельца 2026-11-20: **«светофор»
severity**: `error` — `provider_error`/`internal`/`empty`/`denied`/`orphaned`; `warning` —
`steps_limit`/`context_budget`/`output_limit`/`restart`/`budget_exhausted`; `neutral` — `stopped_by_user`; `resumable`
(кнопка «Продолжить») — только `provider_error`/`internal`/`empty`. Тело блока — только текст
провайдера (`provider_error`), модель в подписи не дублируется, `attempts`/`retryable` — в тултипе.
`steps_limit` с доставленным отчётом показывается как «завершено с ограничением»
(`report_delivered`), у фонового прогона появился статус `limit`.

## Статус в коде

- нормализатор и писатель: `engine/stop-reason.ts` (11 причин, конверт, `report_delivered`),
  `engine/stop-record.ts` (`appendStopRecord`/`hasStopRecord`, дедуп, обфускация);
- писатели — перечислены выше (8 точек в `run-cycle.ts`, 2 в `process-finalize.ts`,
  `errors.ts`, `orchestrator.ts`, `lost-records.ts`, `deps.ts` ×2);
- таксономия: `engine/llm-error.ts` (`quota_exceeded`, `UNRECOVERABLE_TYPES`), тексты —
  `engine/system-messages.ts` + `shared/i18n`;
- UI: `lib/stopReason.ts`, `components/chat/{ChatMessage,SubagentResumeBar,ChatTab,Notice}.tsx`,
  i18n `chat.notice.stopReason.*` (ru+en);
- спеки: `docs/CONFIGURATION.md` §«Восстановление после рестарта», `docs/API_V2.md` §5.5,
  аддендум в [ADR-041](./adr-041-llm-error-taxonomy.md);
- тесты: `engine/{stop-reason,stop-record}.test.ts`, `engine/tools/task/run-cycle.test.ts`
  (в т.ч. «`role: 'error'` больше не создаётся»), `engine/background/lost-records.test.ts`,
  `lib/stopReason.test.ts` (перепись «таблица == union `StopReason`»),
  `ChatMessage.execution-stopped.test.tsx`, `SubagentResumeBar.test.tsx`.

## Границы

Legacy не мигрируем: старые `role: 'error'` в дочерних сессиях и скрытые assistant-ошибки в основных
рендерятся как раньше (`isLlmFailureMessage` остаётся и на новую запись не срабатывает — у неё
`role: 'user'`); бэкфилл истории не делается. Ошибки инструментов — это результаты инструментов, а не
остановка хода. Политика ретраев меняется только в части квоты.

## Аддендум (2026-12-05, факт и проекция)

Durable-запись `execution_stopped` и проекция `status.lastTurn` отвечают на **разные** вопросы, и их
нельзя путать: одна — «что случилось с ходом», другая — «что показывать в индикаторах».

1. **`execution_stopped` — факт.** Служебное сообщение истории (`role: 'user'`,
   `author: 'System'`, `metadata.type = 'execution_stopped'`, `reason`/`error_type`/`retryable`/
   `attempts`/`turn_id`) фиксирует, что ход оборвался, и остаётся в ленте навсегда
   (`docs/MESSAGE_FLOW.md` §8.16). Продолжение хода факт не переписывает — меняется только его
   статус: `metadata.superseded_by_resume: true`
   ([ADR-149](./adr-149-subagent-control-auto-recovery.md), аддендум «пометка продолженной
   остановки»).
2. **`status.lastTurn` — проекция.** `{outcome, reason?, at}` — durable-исход **последнего** хода
   для индикаторов, которые не читают историю: плашка финальной ошибки (`StreamErrorPanel`), цвет
   названия сессии в дереве (`packages/ui/src/lib/sessionBadgeState.ts`), доступность «Повторить»
   (`RESUMABLE_TURN_ERROR_REASONS` в `sessions/manager.ts`). Пишется финализатором
   (`recordLastTurn`, `engine/orchestrator/last-turn.ts` — точечная `mutateMeta` без `updatedAt`),
   отдаётся в DTO как `status.last_turn`. Это именно проекция: новый ход её перезапишет, а факт
   остановки прежнего хода останется в ленте.
3. **Индикатор — производная, а не состояние.** UI не хранит «ошибку» как отдельное состояние, а
   выводит её из durable-источников: плашка/баннер гаснут, когда durable-исход не ошибка или
   появилась более новая запись; локальные отметки (`dismissedDurableErrorBySession`,
   `dismissed_error_turn_key`) привязаны к ключу исхода `turnKey("<outcome>|<at>")`
   (`packages/ui/src/lib/sessionBadgeState.ts`) и устаревают сами при смене исхода; помеченная
   `superseded_by_resume` запись остановки ошибкой не считается
   (`packages/ui/src/lib/stopRecord.ts`). Следствие: после перезагрузки UI обязан перерисовать всё
   из durable-источников — и **не должен** воскрешать ошибку по запоздавшему событию догона
   ([ADR-118](./adr-118-message-stream-v2.md) §6, `docs/MESSAGE_FLOW.md` §8.14 п. 7).

## История

- 2026-12-05 — аддендум: факт (`execution_stopped`) и проекция (`status.lastTurn`) разделены;
  индикатор — производная durable-источников, а не состояние: локальные отметки привязаны к
  `turnKey`, событие ошибку не воскрешает.
- 2026-11-26 — PROP-143 принят как ADR-150; зафиксирована замена «одной красной плашки» на «светофор»
  severity и «лимит с отчётом ≠ ошибка».
