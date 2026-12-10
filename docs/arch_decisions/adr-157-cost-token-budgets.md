# ADR-157: Бюджеты стоимости и токенов — лимиты на пользователя и проект, мягкий на границе шага и жёсткий на общем шве доставки

> **Статус:** ✅ Реализовано (2026-12-11). Runtime-секция `budgets` (`defaults.user`/`defaults.project`, карты `users`/`projects`, правило `{period, cost{amount,currency}, tokens, mode, bypassRoles}`), оценщик на роллапах аналитики с кешем 30 с и дельтой текущих ходов, мягкий лимит на границе шага (уведомление модели + durable `budget_exhausted` + `status.queueStopped`), жёсткий — на общем шве доставки (`429 BUDGET_EXHAUSTED` / WS-кадр `error` / отказ cron-доставки), bypass восстановления (`metadata.resumed`) и ролей (`ADMIN`/`LEAD`), fail-closed при недоступных роллапах, `GET/PUT/DELETE /api/v2/settings/budgets` + `GET /settings/budgets/usage`, метрика `synth_admission_rejected_total{reason}`, UI-раздел «Лимиты и бюджеты».
> **Связано:** [ADR-102](./adr-102-analytics-reports.md) (суточные роллапы — **единственный** агрегат расхода, источник лимита), [ADR-118](./adr-118-message-stream-v2.md) (шов доставки сообщения, события/сводки), [ADR-150](./adr-150-stop-reason-history.md) (durable-причина остановки `execution_stopped`), [ADR-155](./adr-155-history-protocol-integrity.md) (почему восстановление и ремонт обязаны обходить лимит), [ADR-098](./adr-098-storage-degraded-recovery.md) (деградация хранилища → fail-closed), [ADR-096](./adr-096-storage-layer.md) (порт runtime-настроек), [ADR-029](./adr-029-granular-permissions.md)/[ADR-156](./adr-156-model-groups.md) (субъект проверки — **владелец** сессии, а не запросивший), [ADR-104](./adr-104-mid-turn-steering.md) (граница шага, `steerInbox`), [ADR-089](./adr-089-external-events-automation.md) (единый funnel приёма), [ADR-094](./adr-094-observability-metrics.md) (контракт метрик). Спецификация API — [docs/API_V2.md](../API_V2.md) §5.21, конфигурация — [docs/CONFIGURATION.md](../CONFIGURATION.md) §«Лимиты и бюджеты», каталог метрики — [docs/OBSERVABILITY.md](../OBSERVABILITY.md), оси/агрегаты — [docs/ANALYTICS.md](../ANALYTICS.md).

## Контекст

Инстанс умел считать расход, но не умел его ограничивать:

1. **Стоимость считалась, но ни на что не влияла.** `computeMessageCost` и семейство роллапов `usage` (ADR-102) дают агрегат «кто и на какую сумму потратил за сутки», UI-отчёт это показывает — но инстанс продолжал принимать запросы после того, как пользователь или проект выжгли бюджет в разы. Единственным ограничителем был ручной «Стоп» и лимит шагов агента (`maxSteps`), который к деньгам отношения не имеет.
2. **Нужен лимит двух областей, а не одного счётчика.** Расход интересен и «на человека» (персональная квота в команде), и «на проект» (себестоимость продукта): один и тот же ход пишет расход в обе оси, и лимит должен срабатывать по **любой** из них, а не по одной выбранной.
3. **Мультивалютность — не гипотеза.** Провайдеры инстанса тарифицируются в разных валютах (`CURRENCIES = RUB|USD|CNY`), роллап хранит `costByCurrency`, а курсов в инстансе нет и заводить их — отдельная подсистема с внешним источником и своей погрешностью.
4. **Единственный готовый агрегат — роллапы.** Читать расход «по истории» значило бы перебирать сообщения всех сессий пользователя на каждый шаг хода; на длинной истории это секунды и мегабайты на каждую проверку. Роллап уже агрегирован по осям `user`/`project` и лежит в одном бакете на сутки.
5. **Лимит, который обходится сменой транспорта, — не лимит.** Запрос приходит HTTP-роутом, WS-кадром `send_message`, cron-таймером, фоновым уведомлением и «возвратом» сообщения в очередь. Проверка в каждом пути разошлась бы (десять копий правила — уже проходили), поэтому нужен **один шов**.

Требования, задавшие форму решения:

- решение принимается до постановки сообщения в очередь: отказ не оставляет в очереди «мёртвый» ход;
- уже начатый ход не рвётся посередине (оборванный ход = незакрытые `tool_call_id`, ADR-155): мягкий лимит **доигрывает** ход, но запрещает следующий;
- восстановление и ремонт (recovery/retry, `resume-subagent`, boot-доигрывание, `turn-repair`) лимитом не блокируются — иначе история остаётся с открытыми вызовами, и следующий запрос получает от провайдера 400;
- администратор не запирает сам себя, а сквозной обзор `LEAD` остаётся сквозным;
- администратор видит, **сколько уже израсходовано** и в какой валюте, — иначе лимит ставится «на глаз» и сразу оказывается неверным.

## Решение

### Модель данных и хранение

- Контракт — `packages/shared/src/types/budgets.ts`:
  `BudgetsConfig {defaults?{user?,project?}, users?, projects?}`; `BudgetRule {period?: 'day'|'month', cost?: {amount, currency}, tokens?: number, mode?: 'soft'|'hard'|'both', bypassRoles?: string[]}`; дефолты `DEFAULT_BUDGET_PERIOD='day'`, `DEFAULT_BUDGET_MODE='both'`, `DEFAULT_BUDGET_BYPASS_ROLES=['ADMIN','LEAD']`; пределы `MAX_BUDGET_RECORDS=500` (на карту), `MAX_BUDGET_BYPASS_ROLES=16` (на правило).
- Валидация записи — zod (`budgetsConfigSchema`, `packages/shared/src/schemas/index.ts`): `amount >= 0`, `currency` из `CURRENCIES` (enum — новая валюта добавляется осознанно), `tokens` — целое `>= 0`, непустые id, ≤ `MAX_BUDGET_RECORDS` записей на `users`/`projects`. Чтение — **толерантное** (`normalizeBudgetsConfig`/`normalizeBudgetRule`): файл `settings.json` могли править руками, неизвестные значения отбрасываются, а не роняют инстанс.
- Эффективное правило области — `resolveBudgetRule`: индивидуальная запись (`users[<id>]`/`projects[<id>]`) приоритетнее `defaults`. Правило **без порогов** (`{}`) ничего не ограничивает: это заготовка записи, а не «лимит 0».
- Хранение — порт runtime-настроек (`SettingsRepository.getBudgets/setBudgets/clearBudgets`, ADR-096): `settings.json` (файл), память, PG. Секция `budgets` — **только runtime**: в `config.yaml` её нет (правил много и они структурные, а env-переопределение секции не вводится), поэтому `envLocked: false` и `defaults: {}` в ответе API — не заглушка, а факт.

### Окно периода и одна валюта на лимит

- Период — **календарный** `day`/`month` в **UTC** (`budgetWindow`, источник «сегодня» — `utcDay` из аналитики): окно от начала суток/месяца до текущих суток включительно. Совпадение с бакетом роллапа — обязательное условие: иначе лимит и отчёт считали бы разные интервалы, и цифры в UI не сходились бы с моментом срабатывания.
- Денежный лимит несёт **валюту** и сравнивается только с расходом в этой валюте (`used.costByCurrency[limit.currency]`). Расход в других валютах не пересчитывается и не суммируется — он показывается отдельно (`GET /settings/budgets/usage` → `costByCurrency`), а лимит в неизрасходованной валюте просто не срабатывает. Токенный лимит валюты не знает.
- Токены лимита — сумма пяти компонент (`usageTokens`/`rollupTokens`): `input + output + cache_read + cache_write + reasoning`. Это не `totalTokens` провайдера: у части провайдеров он не включает кэш и размышления, и лимит «по токенам» считал бы меньше, чем реально потрачено.
- Сравнение — `used >= limit` (порог включающий): `amount: 0` означает «бюджета нет», и первый же расход его превышает.

### Учёт: роллапы плюс дельта текущих ходов

- База расхода — `AnalyticsRollupRepository.query({family:'usage', from, to, dimensions:{user|project: id}})` (ADR-102). Прямого чтения истории сессий нет: лимит не должен зависеть от того, сколько сообщений придётся перебрать.
- Кеш чтения роллапов — **процессный**, `cacheTtlMs` (дефолт 30 с): бюджет не повод ходить в хранилище на каждый шаг.
- **Дельта текущих ходов** (`recordUsage`, in-memory, `deltaTtlMs` = 10 мин) учитывает usage шага **сразу**, не дожидаясь, пока запись попадёт в роллап. Без неё лимит «не видит» расход хода до его финализации, и один длинный ход (десятки шагов) израсходовал бы в разы больше порога.
- Дельта **не сбрасывается** при обновлении кеша роллапов: шаг мог быть уже посчитан в роллапе, и тогда его сумма войдёт дважды. Направление ошибки выбрано осознанно — **fail-closed** (лимит сработает на один шаг раньше), обратное (недосчёт) означало бы обход лимита.
- Один оценщик и одна служба **на процесс** (`server/app/deps.ts`): кеш и дельта общие для HTTP-приёма, WS, cron/таймеров и движка — иначе каждый путь считал бы расход по-своему и лимит обходился бы сменой транспорта.

### Недоступные роллапы — fail-closed

Деградированное хранилище (ADR-098) или ошибка порта → расход `null` → `degraded: true`, и лимит считается **исчерпанным** по режиму правила (hard-составляющая → отказ приёма, только soft → уведомление на границе шага). Альтернатива «нет данных — нет ограничения» отвергнута осознанно: она позволяла бы обходить лимит отключением БД. Предупреждение в лог — не чаще `degradedLogIntervalMs` (60 с), чтобы деградация не залила журнал.

### Субъект проверки — владелец сессии

Точки приёма знают только `sessionId`, а решение требует субъекта: `userId` (владелец сессии — `ownerId ?? userId`, как у ACL моделей), `projectId`, роли владельца. Резолв — `BudgetService.subjectOf` (кеш 30 с). Проверяется **владелец**, а не запросивший: ход исполняется от его имени и его бюджетом, поэтому `ADMIN`, отправивший сообщение в чужую сессию, не переводит расход на себя. Локальный владелец standalone имеет роли `ADMIN` (инвариант 19) — и потому попадает под bypass по умолчанию.

### Принуждение: soft — граница шага

`BudgetService.checkStep` вызывается в оркестраторе на границе шага (`engine/orchestrator.ts`, рядом с `stepLimitStep` и **до** сборки запроса) и **не рвёт ход**:

- при превышении (soft-режим; hard на уже начатом ходу ведёт себя так же) модель получает отдельным сообщением запроса (не в историю — как ремарка после ошибки инструмента) уведомление `turn.budget_exhausted_notice`: «бюджет исчерпан, заверши работу, новые запросы будут отклонены до сброса периода»;
- после финала хода пишутся два durable-факта (`_applyBudgetStop`): причина остановки `execution_stopped reason='budget_exhausted'` (поля `limit`, `budgetScope`, `budgetPeriod`, `budgetUsed`, `budgetCurrency?`; дедуп по `streamId`, ADR-150) и `status.queueStopped` + `queueStoppedAt` (точечная мутация, `touchUpdatedAt:false` — служебная метка не двигает время сессии). Без второго очередь запускала бы ходы подряд, каждый из которых заведомо не проходит лимит;
- снятие остановки — человеком (`POST /queue/:sessionId/resume`) или новым вводом; шаблон `stop.budget_exhausted` даёт текст плашки в UI.

### Принуждение: hard — общий шов доставки

Проверка стоит **до любой записи** (обфускация, `pendingMessages`, события) и покрывает все пути постановки сообщения:

- `enqueueUserMessage(..., {admission})` (`queue/processor.ts`) — HTTP-приём промпта (`POST /sessions/:id/prompt`), WS-кадр `send_message`, cron/таймеры и фоновые доставки (`deps.deliver`, `server/app/deps.ts`). Отказ **пробрасывается**: HTTP → `429 BUDGET_EXHAUSTED` с `details{scope, period, limit, used, currency?}` (плоские: текст собирает клиент), WS → кадр `{type:'error', data:{code:'BUDGET_EXHAUSTED', details}}`, cron/таймер → запись в журнал (`event.ingress` отмечает ошибку) без постановки в очередь;
- `claimPending(..., {admission})` — второй шов на **захвате** сообщения процессором: пути, которые кладут сообщение в очередь мимо `enqueueUserMessage` (возврат steer-остатка, восстановление in-flight хода, прямая дозапись в `pendingMessages`), обязаны упереться в тот же лимит, иначе hard-бюджет обходится «вернуть сообщение в очередь». Отказ (`claimed:false, reason:'budget_exhausted'`) **не** выбрасывает сообщение: оно остаётся в очереди (отложено до сброса периода), публикуется `queue.stalled` с `pending_count`, процессор завершает цикл, чтобы не крутиться вхолостую;
- ошибка самого шва (не отказ) ввод **не запрещает**: лимит — ограничитель, а не точка отказа инстанса.

Проверка на приёме повторяет порядок остальных гейтов (`PROVIDER_DISABLED`/`MODEL_DISABLED`/ACL/`CONTEXT_WINDOW_EXCEEDED`): всё, что может отвергнуть ход, отвергает его **до** очереди.

### Bypass: восстановление и роли

- **Восстановление и ремонт** — безусловный bypass: `metadata.resumed === true` (recovery/retry, `resume-subagent`, boot-доигрывание, `turn-repair`). Это не новый запрос человека, а доигрывание уже принятого; отказ оставил бы незакрытые `tool_call_id` и сломал бы следующий ход от провайдера (ADR-155).
- **Роли** — `bypassRoles` правила (дефолт `ADMIN`/`LEAD`). `ADMIN` управляет лимитами и не должен запирать сам себя; `LEAD` — сквозной обзор инстанса. Правило то же, что у ACL моделей: право наблюдения/администрирования не урезается квотой. Список настраивается, но пустой список означает «дефолт», а не «никого» — иначе очистка поля незаметно меняла бы политику.
- Bypass не «отключает» проверку целиком: он снимает лимит для конкретной области, и решение помечается `bypassed: true` (для журнала/диагностики).

### HTTP-фасад и аудит

`createBudgetSettingsRoutes` (`packages/core/src/server/routes/settings-budgets.ts`, монтируется в `server/app/mount-routes.ts` и `backend/src/app/mount-routes.ts`):

- `GET /api/v2/settings/budgets` → `{value, saved, defaults, source:'runtime'|'default', envLocked:false, restartRequired:false}`;
- `PUT /api/v2/settings/budgets` — **полная замена** секции; принимаются обе формы тела (секция в корне `{defaults, users, projects}` и обёртка `{value:{…}}` — как у соседних runtime-секций), невалидное → `400 VALIDATION_ERROR` с путём поля; после записи кеш оценщика и кеш субъекта сбрасываются (`BudgetService.reset`), иначе новый лимит «не видит» старые цифры в пределах TTL;
- `DELETE /api/v2/settings/budgets` — сброс runtime-секции (`clearBudgets`) + тот же сброс кеша;
- `GET /api/v2/settings/budgets/usage?userId=&projectId=` — расход за период по запрошенным областям с разбивкой по валютам, эффективным периодом, границами окна, лимитами и `exceeded` (`none`/`soft`/`hard`); ни одного параметра → `400 VALIDATION_ERROR`; сервис бюджета не подключён → `503 SERVICE_UNAVAILABLE`. Флаг `degraded` в отчёте говорит, что цифры пустые именно из-за недоступных роллапов (а лимит при этом действует fail-closed);
- права: чтение — `ADMIN`/`LEAD` (guard'ы передаёт монтирующая сторона), запись — `ADMIN`; аудит — `scope:'limits'` (`action:'update'|'reset'`, до/после), та же область, что у лимита операций.

### Метрика

`synth_admission_rejected_total{reason}` (`metrics/collectors/admission.ts`): `reason` — `budget_hard` (жёсткий вердикт: запрос не принят на шве доставки — либо hard-вердикт на границе уже начатого хода, который доигрывается) либо `budget_soft` (мягкий вердикт на границе шага: уведомление модели, после финала `budget_exhausted`); неизвестное значение сводится к `other`. Лейблов `user_id`/`project_id`/`session_id` **нет** — это и кардинальность, и утечка идентификаторов в скрейп (ADR-094); область-виновник видна в `details` ответа, в журнале и в уведомлении модели. Ошибка записи метрики не влияет на решение о бюджете.

### UI

Раздел «Лимиты и бюджеты» (`packages/ui/src/components/settings/BudgetSettings.tsx` + `BudgetRuleEditor.tsx`, `BudgetOverridesSection.tsx`, `BudgetUsagePanel.tsx`, чистая логика черновика — `budget-draft.ts`, API-домен — `lib/api/budgets.ts`): дефолты по областям, индивидуальные переопределения, редактор правила (период, стоимость+валюта, токены, режим, bypass-роли) и панель текущего расхода по валютам. В чате при `429 BUDGET_EXHAUSTED` показывается плашка (`SendBlockedPanel.tsx`), в ленте — причина остановки `budget_exhausted` (`lib/stopReason.ts`).

## Альтернативы (отклонены)

1. **Мультивалютные лимиты с конвертацией по курсу.** «Лимит 1000 ₽, потраченное в $ пересчитываем по курсу ЦБ» — отклонено: курс требует внешнего источника, ежедневного обновления и кеша, у курса есть погрешность и дата, а результат проверки становится недетерминированным (один и тот же ход проходит или не проходит в зависимости от того, обновился ли курс). Плюс лимит «в валюте, которой у пользователя нет в тарифах» вёл бы себя непредсказуемо. Решение: **одна валюта на лимит**, остальные валюты — только в отчёте; кто хочет общий предел — ставит лимиты на каждой используемой валюте.
2. **Лимит только на HTTP-приёме промпта.** Отклонено: WS-кадр `send_message`, cron/таймеры, фоновые уведомления и «возврат» сообщения в очередь обходили бы лимит сменой транспорта — ровно тот класс дефекта, ради которого в проекте заведены единые швы (инварианты 16/26). Проверка живёт на общем шве доставки и **повторяется** на захвате очереди.
3. **Без bypass для восстановления.** Отклонено: прерванный ход (рестарт, сбой провайдера, потеря прогона) оставляет открытые `tool_call_id`; отказ восстановления по бюджету оставил бы их навсегда, и следующий запрос человека получил бы от провайдера 400 (ADR-155). Восстановление — доигрывание уже принятого, а не новый расход.
4. **Без bypass для ролей.** Отклонено: `ADMIN` с исчерпанным лимитом не смог бы войти в раздел и поднять себе лимит (запереть себя может любой лимит без исключения), а `LEAD` потерял бы сквозной обзор. То же правило действует у ACL моделей.
5. **Лимит по истории сообщений вместо роллапов.** Отклонено: чтение истории всех сессий пользователя на каждый шаг — секунды и мегабайты; роллап уже агрегирован и лежит одним бакетом. Плата — зависимость от актуальности роллапа (см. ограничения).
6. **Отказ «на месте», без доигрывания хода (hard сразу в движке).** Отклонено: обрыв хода посреди шага рвёт пары `toolUse`/`toolResult` и оставляет частичный ответ, который нельзя продолжить. Мягкий режим доигрывает начатый ход и запрещает следующий — «бюджет кончился» не превращается в «работа сломана».
7. **Fail-open при недоступных роллапах.** Отклонено: «нет данных — нет ограничения» даёт тривиальный обход (отключить БД/деградировать хранилище). Выбрано fail-closed с громким предупреждением в лог и флагом `degraded` в отчёте.

## Последствия

**Положительные**

- Инстанс перестаёт «жечь деньги» молча: предел задаётся на человека и на проект, срабатывает по любой из осей, и администратор видит расход до того, как ставить цифру.
- Один шов доставки + повтор на захвате очереди: лимит нельзя обойти ни сменой транспорта, ни возвратом сообщения в очередь.
- Начатый ход не рвётся: модель получает вежливое «заверши работу» и отдаёт отчёт, история остаётся целой (пары tool-вызовов не разъезжаются).
- Восстановление и ремонт не блокируются — история не накапливает открытые вызовы.
- Расход считается на существующем агрегате (ADR-102): новой подсистемы записи нет, отчёт `usage` и лимит говорят об одном и том же.
- Метрика отвечает на вопрос «как часто упираемся в лимит» без кардинальности по пользователям и проектам.

**Отрицательные / ограничения**

- **Двойной счёт в окне TTL дельты.** Пока шаг не попал в роллап, его расход живёт в памяти, а после обновления кеша роллапов может войти второй раз. Ошибка намеренно в сторону fail-closed (лимит сработает на один шаг раньше); период «двойного счёта» ограничен `deltaTtlMs` (10 мин).
- **Расхождение с роллапами.** Проверка берёт кеш (30 с) + дельту, отчёт — те же данные, но в другой момент; при границе суток UTC окно меняется «на глазах»: только что потраченное вчера не уменьшает сегодняшний лимит, а отчёт за вчера ещё может показать старые цифры до обновления кеша.
- **Оси `session` в роллапах нет** (осознанно, ADR-102): лимит на **сессию** этим решением не выражается — только `user`/`project`. Сессионный расход берётся из `GET /sessions/:id/stats`, а не из роллапов.
- **Только `day`/`month`.** Недельных, квартальных и произвольных окон нет; «месяц» — календарный UTC, а не 30 дней и не TZ инстанса.
- **Секция только runtime.** В `config.yaml` и env её нет: развернуть инстанс «с готовыми лимитами» декларативно (Helm/ansible) нельзя — нужен `PUT /settings/budgets` после старта. Это осознанно (правил много и они структурные), но означает, что лимиты не версионируются вместе с конфигом.
- **Кеш и дельта — per-process.** В multi-replica каждая реплика считает дельту своей частью ходов: суммарный расход виден только по роллапам (после финализации), поэтому в коротком окне лимит на реплике может сработать позже, чем на инстансе в целом.
- **Правила не применяются к уже начатым ходам ретроактивно**: снижение лимита посреди хода даст уведомление на ближайшей границе шага, но не отменит текущий вызов.
- **`bypassRoles` — роли инстанса**, а не проектные: проектная роль `OWNER` сама по себе лимит не снимает.

## Реализация (ссылки на код)

- Контракт и нормализация: `packages/shared/src/types/budgets.ts` (`BudgetsConfig`, `BudgetRule`, `BudgetScopeUsage`, `BudgetUsageReport`, `DEFAULT_BUDGET_BYPASS_ROLES`, `MAX_BUDGET_RECORDS`, `normalizeBudgetsConfig`, `normalizeBudgetRule`, `resolveBudgetRule`, `hasHardMode`, `hasSoftMode`, `budgetBypassRoles`); схема — `packages/shared/src/schemas/index.ts` (`budgetRuleSchema`, `budgetsConfigSchema`, `currencySchema`).
- Оценщик: `packages/core/src/budgets/evaluator.ts` (`BudgetEvaluator` — `decide`, `amounts`, `describeUsage`, `recordUsage`, `reset`; `budgetWindow`, `usageTokens`, `rollupTokens`, `readBudgetsConfig`).
- Шов и отказы: `packages/core/src/budgets/service.ts` (`BudgetService` — `admit`, `checkStep`, `recordStepUsage`, `describeUsage`, `subjectOf`; `rejectionOf`, `verdictOf`), типы — `packages/core/src/budgets/types.ts` (`BudgetGate`, `BudgetExhaustedError`, `BudgetRejectionDetails`), публичные экспорты — `packages/core/src/budgets/index.ts`.
- Принуждение (hard): `packages/core/src/queue/processor.ts` (`EnqueueOptions.admission`, `enqueueUserMessage`, `claimPending` + `ClaimPendingOutcome.reason='budget_exhausted'`, `setAdmission`); сборка — `packages/core/src/server/app/deps.ts` (`BudgetEvaluator`/`BudgetService` на процесс, `budgetAdmission` с bypass `metadata.resumed`, шов `deps.deliver` для cron/таймеров).
- Принуждение (soft): `packages/core/src/engine/orchestrator.ts` (`budgets: Pick<BudgetGate,'checkStep'|'recordStepUsage'>`, проверка на границе шага, `recordStepUsage` после шага, `_applyBudgetStop` → `appendStopRecord` + `status.queueStopped`).
- Тексты и причина остановки: `packages/core/src/engine/system-messages.ts` (`turn.budget_exhausted_notice`, `stop.budget_exhausted`), `packages/core/src/engine/stop-reason.ts` (`StopReason='budget_exhausted'`, поля `budgetScope`/`budgetPeriod`/`budgetUsed`/`budgetCurrency`).
- HTTP: `packages/core/src/server/routes/settings-budgets.ts` (`createBudgetSettingsRoutes`), монтирование — `packages/core/src/server/app/mount-routes.ts`, `packages/backend/src/app/mount-routes.ts`; `429 BUDGET_EXHAUSTED` на приёме — `packages/core/src/server/routes/sessions.ts`; WS-кадр — `packages/core/src/server/app/ws-events.ts`.
- Хранение: `packages/core/src/storage/ports/settings-repository.ts` (`getBudgets`/`setBudgets`/`clearBudgets`), `packages/core/src/storage/runtime-settings.ts`, `packages/core/src/storage/memory/settings.ts`, `packages/storage-postgres/src/ports/principals-settings.ts`.
- Метрика: `packages/core/src/metrics/collectors/admission.ts` (`synth_admission_rejected_total`, `ADMISSION_REJECT_REASONS`, `normalizeAdmissionReason`), регистрация — `packages/core/src/metrics/collectors/index.ts`, `packages/core/src/server/app/deps.ts`.
- UI: `packages/ui/src/components/settings/BudgetSettings.tsx`, `BudgetRuleEditor.tsx`, `BudgetOverridesSection.tsx`, `BudgetUsagePanel.tsx`, `BudgetIdField.tsx`, `budget-draft.ts`, `packages/ui/src/lib/api/budgets.ts`, плашка — `packages/ui/src/components/chat/SendBlockedPanel.tsx`, причина остановки — `packages/ui/src/lib/stopReason.ts`.
- Тесты: `packages/core/src/budgets/evaluator.test.ts` (окно/валюта/дельта/кеш/fail-closed), `packages/core/src/queue/processor-admission.test.ts` (hard-шов на постановке и на захвате), `packages/core/src/server/routes/settings-budgets.test.ts` (CRUD/`usage`/коды/аудит), `packages/core/src/server/routes/sessions-budget.test.ts` (`429 BUDGET_EXHAUSTED` на приёме промпта), `packages/ui/src/components/settings/budget-draft.test.ts` (черновик правила/переопределения), `packages/ui/src/components/settings/BudgetSettings.test.tsx` (секция настроек), `packages/ui/src/lib/api/budgets.test.ts` (API-домен), `packages/ui/src/lib/stopReason.budget.test.ts` и `packages/ui/src/components/chat/SendBlockedPanel.budget.test.tsx` (плашка/причина остановки).
