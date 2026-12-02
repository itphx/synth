# ADR-149: Управление сабагентом на ходу и автовосстановление прерванных прогонов

> **Статус:** ✅ Реализовано
> **Дата:** 2026-11-26 (решения — 2026-11-18 и 2026-11-20, реализация — 2026-11-19…26)
> **Источник:** PROP-142 (управление сабагентом на ходу и автовосстановление прерванных прогонов; файл удалён)
> **Связано:** [ADR-026](./adr-026-subagent-context-modes.md) (режимы контекста), [ADR-104](./adr-104-mid-turn-steering.md) (вмешательство в ход), [ADR-111](./adr-111-background-subagent-sessions.md) (фоновые прогоны), [ADR-113](./adr-113-background-processes.md) (фоновые процессы), [ADR-118](./adr-118-message-stream-v2.md) (поток сообщений), [ADR-092](./adr-092-instance-lifecycle-maintenance.md) (рестарт, п. 7), [ADR-096](./adr-096-storage-layer.md) / [ADR-144](./adr-144-atomic-session-writes.md) (точечные мутации сессии), [ADR-150](./adr-150-stop-reason-history.md) (durable причина остановки — пишется на тех же терминальных переходах).

## Контекст

Сабагент управлялся асимметрично: доставка сообщения в идущий прогон была доступна только снаружи
(`POST /prompt` с `mode: steer|interrupt`), из тулов — лишь «создать», «продолжить свободного»,
«остановить». Продолжение не несло новых указаний (в историю ребёнка шёл только маркер
`task.resume_marker`), а объявленные в схеме `prompt`/`subagent_type` не использовались. Рестарт
терял работу: дочерние сессии recovery **пропускал** («решение за родителем»), фоновые прогоны
переводились в `orphaned` без уведомления, бюджета попыток не было — серия падений давала вечный
цикл «рестарт → возобновление → падение» с расходом LLM.

## Решение

1. **Доставка в ребёнка — часть контракта `task`:** `task({task_id, prompt, delivery?, background?, model?, provider?})`.
   Занятый ребёнок (идёт ход **или** фоновый прогон) → сообщение доставляется, тул сразу возвращает
   `{status}`; `delivery: 'steer'` (default) кладёт инъекцию в `steerInbox` (применяется на границе
   шага, ADR-104), `delivery: 'queue'` — в `pendingMessages` ребёнка, и после прогона выполняется
   **ровно один** проход продолжения (страховка — `background.maxRunsPerSession`).
2. **Свободный ребёнок:** продолжение синхронно в ходе родителя (`<task_result>`); `background: true`
   при `task_id` — «продолжить и не ждать» (фоновый прогон в реестре, итог уведомлением).
3. **Продолжение меняет только модель/провайдер** (точечный `mutateMeta` настроек ребёнка). Агент
   фиксируется при создании: `subagent_type` при `task_id` необязателен, при расхождении — явная
   ошибка `task.agent_switch_unsupported` (тихое игнорирование недопустимо).
4. **Автовосстановление — под бюджетом.** Секция `recovery` (`autoResume`, `maxAttempts`,
   `crashLoop.windowMinutes|maxRestarts`) → чистый планировщик `planBootRecovery` даёт на каждую
   прерванную сессию `resume-main` | `replay-by-parent` | `repair-only` | `deny` (дерево от корня,
   ADR-155 п. 6 — аддендум ниже). Счётчик живёт в `status.recovery` сессии (durable). Дочерняя
   сессия сама не запускается: её открытый `task`-вызов доигрывает родитель
   (`orchestrator.replayOpenTaskCalls`); своей очереди у ребёнка нет. Отказ по бюджету
   терминализирует ход и оставляет след в истории (ADR-150).
5. **Ручной повтор** — `POST /api/v2/sessions/:id/recovery/retry`: сбрасывает бюджет и запускает
   восстановление заново (ребёнок — resume-путём саб-агента, основная — продолжением in-flight хода
   либо запуском процессора очереди). Права — как у прочих `:id`-маршрутов (граничный prefix-guard).

**Границы (сознательно вне объёма):** вложенные сабагенты (`task` у ребёнка — `deny`), вопрос
пользователю от ребёнка (`deny`), блокирующий join к идущему прогону, откат эффектов инструментов,
мультиреплика, возобновление **фоновых процессов** (только честное уведомление). Композер дочерней
сессии остаётся **read-only** (решение 2026-11-20: пользовательский ввод в ребёнка запрещён, ядро
отвечает `403 SUBAGENT_INPUT_BLOCKED` на `prompt`/`steer`/WS `send_message`; доставка от родителя
идёт мимо HTTP-роута и остаётся разрешённой).

## Статус в коде

- доставка и продолжение: `engine/tools/task/{args,tool}.ts` (`delivery`, `background` при `task_id`,
  смена пары, `resume-target.ts`), дренаж очереди ребёнка — `engine/tools/task/run-cycle.ts`;
- бюджет и boot-план: `sessions/recovery.ts` (`evaluateRecovery`, `resetRecoveryState`),
  `sessions/recovery-boot.ts` (`planBootRecovery` — дерево: `resume-main`/`replay-by-parent`/
  `repair-only`/`deny`), `sessions/recovery-boot-apply.ts` (`buildBootRecoveryInput` +
  `applyBootRecoveryPlan`), проводка — `server/app/deps.ts` и `backend/app/deps.ts` (снятие маркеров,
  доигрывание открытых `task`-вызовов, отказ по бюджету, автозапуск очередей);
- конфиг: `recovery.*` в `shared/config/types.ts` + `defaults.ts`, env `SYNTH_RECOVERY_*`
  (`docs/CONFIGURATION.md` §«Восстановление после рестарта»);
- потерянные фоновые прогоны: `engine/background/lost-records.ts` (`reason: 'restart'`, дедуп
  `background:<id>`), статус `orphaned` — `engine/background/service.ts`;
- HTTP: `POST /:id/recovery/retry` (`server/routes/sessions.ts`, форвард для `remote:`, IDOR-матрица и
  route-census), `docs/API_V2.md` §5.5;
- тесты: `sessions/{recovery,recovery-boot,manager-recovery}.test.ts`,
  `engine/tools/task/*` (доставка, авто-продолжение, `background` при `task_id`, смена пары, отказ при
  `task_id` чужого агента), `engine/background/lost-records.test.ts`,
  `server/routes/sessions-subagent.test.ts`.

## Остаток

Закрыт 2026-11-26 — оба пункта сделаны (раздел сохранён как след решения, чтобы вопрос
не переоткрывался).

1. **Кнопка «Повторить восстановление».** DTO отдаёт `status.recovery`
   (`{attempts, attempts_at, last_at}`) и производный `status.recovery_exhausted`
   (единственный источник истины — `evaluateRecovery`). Действие есть в «Процессах»
   (карточка потерянного прогона), в плашке дочерней сессии (`SubagentResumeBar`) и в плашке
   основной сессии над композером (`ChatTab`); все ведут в
   `POST /sessions/:id/recovery/retry` с разбором `202` / `200 nothing_to_resume` / `409 LOCKED`.
   Бюджет для **сводок** (`session.updated`) задаётся boot-контуром один раз
   (`setSummaryRecoveryBudget`): без этого событие уходило с `recovery_exhausted: false`,
   и UI, мержащий событие поверх записи сессии, терял плашку после любого события.
2. **`recovery.*` в runtime-настройках.** Секция в `RuntimeSettings` (+ порт
   `SettingsRepository`: file/memory/PG), фабрика `create*SettingsRoutes` →
   `GET/PUT/DELETE /api/v2/settings/recovery` (`400 VALIDATION_ERROR`,
   `409 ENV_LOCKED` по полю, аудит `scope:'recovery'`, `restartRequired: true`), монтаж
   core + backend (ADMIN). Единая точка сборки бюджета — `resolveRecoveryBudgetFrom`
   (env > runtime > config > дефолт), её читает boot-контур. UI — «Настройки →
   Фоновые прогоны → Восстановление после рестарта» (`background-recovery`): бейджи
   источника / env-lock / «после перезапуска», вложенный `crashLoop`, записи в каталоге
   поиска настроек.

## Последствия

Родитель управляет ребёнком из тулов, не выходя в HTTP; доставка и продолжение описаны одним контрактом
(`delivery` × `background`); рестарт больше не «съедает» оплаченную работу молча — ходы возобновляются,
а отказ и потеря прогона видны и человеку, и модели. Цена: счётчик и маркеры в записи сессии
(`status.recovery`, `currentStream.owner`) и обязанность boot-контура не запускать автопродолжение без
бюджета.

## История

- 2026-11-26 — PROP-142 принят как ADR-149 (реализация в коде зафиксирована, остаток — UI-кнопка
  `recovery/retry` и runtime-секция `recovery`).
- 2026-11-26 — остаток закрыт: DTO `status.recovery`/`recovery_exhausted` (включая сводки
  событий), runtime-секция `recovery` + `GET/PUT/DELETE /api/v2/settings/recovery`, действия
  «Повторить восстановление» в UI.

## Аддендум (2026-12-02, ADR-155)

Инцидент `mx5wxqhp-1-wxc6abuu` показал, что доставка итога возобновления **в историю родителя**
несовместима с протоколом tool-пар: resume идёт внутри хода родителя (inline авто-путь) или сразу
после него (фон), а `user`-сообщение, попавшее между `assistant(tool_calls)` и его `tool`-результатами,
даёт терминальный `400` провайдера на **каждом** следующем ходе. Изменения:

1. **resume в историю родителя не пишет** — ни авто-путь, ни ручной `POST /:id/recovery/retry`.
   Итог возвращается вызывающему (результат тула `task` / запись реестра фоновых прогонов),
   факт и параметры — в лог и debug-запись (`session.settings.debugEnabled`).
2. **Продолжение инициирует родитель**: `task({resume_session_id})` — человек просит об этом в чате,
   итог приходит обычным tool-результатом (ADR-155 п. 4, 6).
3. **Явная просьба человека сбрасывает бюджет** попыток хода ребёнка (паритет `recovery/retry`);
   crash-loop-предохранитель остаётся.
4. **Восстановление — деревом от корня** (ADR-155 п. 6): boot-план больше не поднимает ребёнка
   независимо от того, ждёт ли его родитель; дети доигрываются как открытые вызовы родителя,
   «сиротские» автоматически не поднимаются.
5. **Durable-связка `parent_call_id`** (`Session.parentCallId`) — без неё после рестарта нельзя
   сопоставить открытый `tool_call_id` с ребёнком.

## История (продолжение)

- 2026-12-02 — аддендум ADR-155: resume не пишет в родителя, `task.resume_session_id`, durable
  `parent_call_id`, модель «восстановление = доигрывание вызова».
