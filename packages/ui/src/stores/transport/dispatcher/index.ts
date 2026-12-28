import { useAddonsStore } from '../../addonsStore'
import { useAgentsStore } from '../../agentsStore'
import { useCredentialsStore } from '../../credentialsStore'
import { useDictionariesStore } from '../../dictionariesStore'
import { useEventsStore } from '../../eventsStore'
import { useExecutionProfilesStore } from '../../executionProfilesStore'
import { useIdentitiesStore } from '../../identitiesStore'
import { useMcpStore } from '../../mcpStore'
import { useSecretsStore } from '../../secretsStore'
import { useMemoryStore } from '../../memoryStore'
import { usePacksStore } from '../../packsStore'
import { usePipelinesStore } from '../../pipelinesStore'
import { usePluginsStore } from '../../pluginsStore'
import { useProcessesStore } from '../../processesStore'
import { useProvidersStore } from '../../providersStore'
import { useSkillsStore } from '../../skillsStore'
import { useSnippetsStore } from '../../snippetsStore'
import { useTerminalsStore } from '../../terminalsStore'
import { useTimersStore } from '../../timersStore'
import { useUsersStore } from '../../usersStore'
import { useUIStore } from '../../useUIStore'
import { useWebhooksStore } from '../../webhooksStore'
import { useWorktreesStore } from '../../worktreesStore'
import { INSTANCE_CHANNEL_ID, lastEventSeqBySession } from '../event-seq'
import { isTurnEvent, lastEventAtBySession, lastTurnEventAtBySession } from '../live-turn'
import { handleApprovalEvents } from './approvals'
import { BACKGROUND_FINISH_EVENTS, applyChildSessionSummary, notifyBackgroundRun, refreshBlockingSnapshot, refreshListSnapshot } from './background'
import { createSessionEventScope } from './context'
import { handleMessagesEvents } from './messages'
import { handleSessionEvents } from './session'
import { handleStreamEvents } from './stream'
import { refreshSessionFromApi, updatedEventScope } from './support'
import { handleToolEvents } from './tools'
import { handleTurnEvents } from './turn'
import { notifyMessage } from '@/hooks/useNotification'
import { i18nText } from '@/lib/i18n/text'
import { isProjectEventChannel, projectIdOfEventChannel } from '@itphx/synth-shared/types'
import type { WSEvent } from '@/lib/api/transport'

// Диспетчер событий шины (ADR-095, шаг T4): конверт кадра — точка догона
// (ADR-118 §6), метки живости хода (ADR-118 §5) — и инстансные события,
// которые приходят без сессии (`pipeline.run.*`, `process.*`/`child.*`,
// `terminal.*`, `timer.*`, `worktree.updated`, семейство `*.updated`).
// События сессии раскладываются по группам `dispatcher/*.ts`: сообщения,
// ход/шаги, поток, вопросы и подтверждения, сессия/проект, инструменты.
//
// Инвариант 27: каждое видимое другому клиенту событие обязано быть
// обработано — иначе лента «залипает» после действий другого клиента.
// Группы покрывают все семейства; новый тип события добавляется в свою группу.
//
// Семейство `*.updated` (`agents`/`mcp`/`skills`/`models`/`execution`/
// `credentials`/`memory`/`users`/`webhooks`/`dictionaries`/`packs`/`plugins`/
// `snippets`/`events`/`identities`) — ресурсы **инстанса**: `sid` у них нет,
// поэтому каждая ветка обрабатывается до проверки сессии и только поднимает
// `revision` своего стора. Раздел настроек перечитывает список без перезагрузки
// страницы — и после своей мутации в другом клиенте/вкладке, и после действий
// администратора; payload `{action, …}` сигналу не нужен, содержимого и
// секретов в событии нет (инвариант 13).

type EventDispatcher = (event: WSEvent) => void

// Экспортируется для юнит-тестов редьюсеров (subagent.retry / subagent.resume.*).
export function createDispatcher(): EventDispatcher {
  return (event: WSEvent) => {
    try {
    const type = event.type
    const payload = (event.data || event) as Record<string, unknown>

    const sid = (event.sessionId as string)
      || (event.session_id as string)
      || (payload.session_id as string)

    // ADR-118 §6: точка догона обновляется на **каждом** применённом событии —
    // до любых ранних `return` веток ниже. Исключение — инстансный канал
    // (`pipeline.run.*`): у него своя нумерация, смешивать с сессионной нельзя.
    // Проектный канал (`project:<id>`, ADR-162) точку догона **держит**: по ней
    // клиент передаёт `maxEventSeq` в `since` при реконнекте.
    if (sid && sid !== INSTANCE_CHANNEL_ID && typeof event.eventSeq === 'number') {
      const prev = lastEventSeqBySession.get(sid) ?? 0
      if (event.eventSeq > prev) lastEventSeqBySession.set(sid, event.eventSeq)
    }

    // Проектный канал (`project:<id>`/`remote:project:<id>`, ADR-162) — не
    // сессия: метки живости/любого кадра на него не пишем (иначе карты растут
    // мусорными ключами и `sessionSilenceMs` получает «тишину» несуществующей
    // сессии).
    const projectChannel = isProjectEventChannel(sid)

    // Метка **любого** события сессии (ADR-118 §5): пишется на каждом кадре,
    // тоже до ранних `return`. Для суждения о живости хода она не годится (см.
    // `lastEventAtBySession`), и решений по чужому терминалу на ней тоже нет:
    // фоновые семейства (`process.*`, `terminal.*`, `timer.*`, `fs.changed`)
    // двигают её постоянно, «тишина» по ней почти нулевая — терминал
    // потерянного хода выглядел бы опоздавшим и ход не закрылся бы никогда.
    if (sid && sid !== INSTANCE_CHANNEL_ID && !projectChannel) {
      lastEventAtBySession.set(sid, Date.now())
    }

    // Предыдущее значение метки **хода** — снимаем строго **до** записи новой
    // (ниже): чужой терминал (`stream.error`/`turn.finished` с чужим id) сам
    // принадлежит семейству событий хода и тоже «освежает» метку, поэтому
    // сравнивать пришлось бы событие с самим собой (тишина всегда 0).
    const prevTurnEventAt = sid && !projectChannel ? lastTurnEventAtBySession.get(sid) : undefined

    // Метка живости **хода** (ADR-118 §5): источник «тишины» для сторожа, для
    // мигания точки в дереве и для решения по чужому терминалу (см.
    // `prevTurnEventAt`). Двигается только событиями хода — фоновая работа
    // (`process.*`, `child.*`, `terminal.*`, `timer.*`, `fs.changed`) ход не
    // оживляет, иначе индикатор мигал бы после остановки хода вечно, а
    // потерянный собственный терминал маскировался бы фоновыми кадрами.
    if (sid && sid !== INSTANCE_CHANNEL_ID && !projectChannel && isTurnEvent(type, payload, sid)) {
      lastTurnEventAtBySession.set(sid, Date.now())
    }

    // ADR-101 §2.12.3: события прогона пайплайна (`pipeline.run.*`) публикуются
    // в **инстансный** канал шины — у них нет сессии (`sessionId` = 'instance'
    // или пусто). Обрабатываем ДО проверки `sid`, иначе они отбрасывались бы
    // как «бессессионные» (инвариант 6: новых транспортных каналов не заводим).
    //
    // Сужено до `pipeline.run.*`/`pipeline.completed`: событие **авторства**
    // `pipeline.updated` идёт в каналы **сессий проекта** и разбирается ниже,
    // в ветке событий сессии (иначе префиксная проверка съела бы его, и список
    // пайплайнов оставался бы устаревшим).
    if (type.startsWith('pipeline.run') || type === 'pipeline.completed') {
      usePipelinesStore.getState().applyRunEvent(payload)
      return
    }

    // PROP-096/097: события единого реестра фоновых прогонов
    // (`process.*`/`child.*`). Они публикуются в канал сессии-владельца, но
    // разбираются ДО проверки `sid`: id сессии лежит в payload, а в кадре
    // WS его может не быть. Существующие подписки `child.*` не затрагиваются:
    // в диспетчере других веток `child.*` нет.
    if (type.startsWith('process.') || type.startsWith('child.')) {
      useProcessesStore.getState().applyEvent(type, payload)
      notifyBackgroundRun(type, payload)
      // Durable-исход хода ребёнка (`child.sessionupdated`) — карточка
      // саб-агента в родителе сверяет с ним свою историческую пометку сбоя.
      applyChildSessionSummary(type, payload)
      // ADR-111 §detach: прогон переехал из блокирующих в фоновые — снимок
      // блокирующих в панели «Процессы» больше не актуален.
      if (type === 'process.detached') refreshBlockingSnapshot()
      // Терминальный переход прогона: список панели перечитывается сразу, а не
      // ждёт пятисекундного поллинга. Событие может прийти из канала дочерней
      // сессии, а запись реестра к этому моменту уже терминальна — карточка
      // обязана обновиться тем же тиком.
      if (BACKGROUND_FINISH_EVENTS.has(type)) refreshListSnapshot()
      return
    }

    // ADR-111 §detach: авто-перевод блокирующих прогонов в фон при steer.
    // Событие публикуется только когда хоть один прогон переведён; UI
    // показывает тост и перечитывает блокирующие (запись ушла из «в процессе
    // хода» в реестр фоновых). Разбирается ДО проверки `sid`: id сессии лежит
    // в payload, в кадре WS его может не быть.
    if (type === 'background.auto_detached') {
      const detached = Array.isArray(payload.detached) ? payload.detached : []
      const count = detached.length
      if (count > 0) {
        notifyMessage({
          text: i18nText('notify.background.autoDetached', { count }),
          type: 'info',
          category: 'system',
          ...(sid && sid !== INSTANCE_CHANNEL_ID && !projectChannel ? { sessionId: sid } : {}),
          requiresAction: false,
        })
      }
      refreshBlockingSnapshot()
      return
    }

    // PROP-132: события терминалов (`terminal.created|updated|exited|deleted`).
    // Терминал принадлежит проекту, а не сессии, поэтому разбираем ДО
    // проверки `sid`: id терминала лежит в payload. Потока вывода по шине
    // нет (сервер его не публикует) — вывод приходит отдельным HTTP-потоком
    // NDJSON (`GET /api/v2/terminals/:id/stream`).
    if (type.startsWith('terminal.')) {
      // События терминала идут в канал **сессии** (у терминала без привязки их
      // нет вовсе), а сам payload привязку не несёт — session_id берём из
      // канала: без него запись в реестре осталась бы «без сессии», и живой
      // привязанный терминал не нашёлся бы (плавающая кнопка, шапка сессии).
      useTerminalsStore
        .getState()
        .applyEvent(
          type,
          sid && sid !== INSTANCE_CHANNEL_ID && !projectChannel
            ? { ...payload, session_id: payload.session_id ?? sid }
            : payload,
        )
      return
    }

    // PROP-141: события таймеров и будильников (`timer.created|updated|fired|
    // cancelled`). Они публикуются в канал сессии-получателя, но разбираются
    // ДО проверки `sid`: id сессии лежит в payload, а в кадре WS его может не
    // быть. Тостов нет — значок активности в дереве сессий показывает, что
    // таймер ждёт срабатывания (событие `fired` само по себе не требует
    // уведомления: сообщение таймера приходит в ленту отдельным ходом).
    if (type.startsWith('timer.')) {
      useTimersStore.getState().applyEvent(type, payload)
      return
    }

    // ADR-114 §6 + ADR-162: инвентарь worktree проекта изменился. Событие
    // идёт в проектный канал (`project:<id>`; старый формат — в каналы сессий
    // проекта), поэтому проект берём из payload (фоллбэк — из канала), не из `sid`.
    // Разбираем ДО проверки `sid`: событие — сигнал «перечитай инвентарь».
    if (type === 'worktree.updated') {
      const projectId =
        (payload.project_id as string | undefined) || projectIdOfEventChannel(sid) || undefined
      useWorktreesStore
        .getState()
        .applyEvent(type, projectId ? { ...payload, project_id: projectId } : payload)
      // Привязка/отвязка меняет рабочий каталог сессии — перечитываем сессию.
      // Только для сессионного канала: `project:<id>` — не id сессии (ADR-162),
      // привязка приходит своим событием сессии.
      if (sid && !projectChannel && (payload.action === 'attached' || payload.action === 'detached')) {
        refreshSessionFromApi(sid)
      }
      return
    }

    // Реестр агентов инстанса изменился (`agents.updated`, инстансный канал
    // шины): агент — ресурс инстанса, а не сессии, поэтому `sid` у события нет
    // — разбираем ДО проверки `sid`. Стор перечитывает состав и поднимает
    // `revision`: селекты агента в чате/настройках и админ-панель «Агенты»
    // обновляются без перезагрузки страницы (payload `{ id, action }` для
    // самого перечитывания не нужен — сигнал говорит «перечитай»).
    if (type === 'agents.updated') {
      useAgentsStore.getState().applyEvent()
      return
    }

    // Реестр MCP-серверов инстанса изменился (`mcp.updated`, инстансный канал
    // шины): реестр — ресурс инстанса, а не сессии, поэтому `sid` у события нет
    // — разбираем ДО проверки `sid`. Стор поднимает `revision`/scoped-счётчики
    // и перечитывает реестр: панели MCP (админская/пользовательская, «Внешние
    // доступы») и селекторы серверов обновляются без перезагрузки страницы.
    // Область события (`scope`/`projectId`/`sessionId`) передаём дальше: по ней
    // панель проекта/сессии понимает, её ли это изменение (чужие события её не
    // перечитывают).
    if (type === 'mcp.updated') {
      useMcpStore.getState().applyEvent(updatedEventScope(payload))
      // Политика MCP (`action: 'policy'` — `settings/tools-policy`,
      // `mcp-policy`, `mcp-network-policy`, `tools-disabled`) меняет не состав
      // реестра, а **эффективные** значения: поднимаем `toolsDisabledTick`,
      // чтобы `ToolsDisabledSettings` и статистика (`StatsTab`) перечитали их
      // без перезагрузки страницы. Своего поллинга нет — только сигнал.
      if (payload.action === 'policy') useUIStore.getState().bumpToolsDisabledTick()
      return
    }

    // Реестр скиллов/бандлов инстанса изменился (`skills.updated`, инстансный
    // канал шины) — тот же путь и та же причина, что у `mcp.updated` выше:
    // скиллы — ресурс инстанса, `sid` у события нет. Стор поднимает
    // `revision`/scoped-счётчики и перечитывает загруженное, а долларовый
    // пикер композера, панели скиллов/команд и вкладки проекта/сессии
    // перечитывают своё без перезагрузки страницы.
    if (type === 'skills.updated') {
      useSkillsStore.getState().applyEvent(updatedEventScope(payload))
      return
    }

    // Каталог провайдеров/моделей инстанса изменился (`models.updated`,
    // инстансный канал шины) — тот же путь и та же причина, что у `mcp.updated`
    // выше: каталог — ресурс инстанса, `sid` у события нет. Стор поднимает
    // `revision`, сбрасывает guard `catalogLoaded` и перечитывает загруженное;
    // селект модели в чате и админ-панели моделей/провайдеров показывают новый
    // состав без перезагрузки страницы.
    if (type === 'models.updated') {
      useProvidersStore.getState().applyEvent()
      return
    }

    // Каталог профилей исполнения изменился (`execution.updated`, инстансный
    // канал шины, ADR-135) — тот же путь и та же причина, что у `models.updated`
    // выше: каталог профилей — ресурс инстанса, `sid` у события нет. Стор
    // поднимает `revision`; раздел «Исполнение» (каталог + пулы) и селекторы
    // профиля агента/проекта/сессии перечитывают каталог без перезагрузки
    // страницы (payload `{action, profileId?, poolName?}` сигналу не нужен).
    if (type === 'execution.updated') {
      useExecutionProfilesStore.getState().applyEvent()
      return
    }

    // Внешние доступы инстанса изменились (`credentials.updated`, инстансный
    // канал шины, ADR-105) — тот же путь и та же причина, что у `mcp.updated`
    // выше: доступ — ресурс инстанса, `sid` у события нет. Стор поднимает
    // `revision`, раздел «Внешние доступы» (`CredentialsSettings`) перечитывает
    // список и статусы без перезагрузки страницы.
    if (type === 'credentials.updated') {
      useCredentialsStore.getState().applyEvent()
      return
    }

    // Слой секретов vault изменился (`secretsupdated`, инстансный канал шины,
    // ADR-151/PROP-145) — тот же путь и та же причина: vault — ресурс инстанса,
    // `sid` у события нет. Стор поднимает `revision`, панель «Секреты»
    // (`SecretsTab`) и сводка перечитывают списки без перезагрузки страницы.
    // Payload — только `{action}`: ни адресации записи/проекта, ни значения,
    // ни маски секрета в событии нет по построению (инвариант 13); для
    // перечитывания списков payload не используется.
    if (type === 'secrets.updated') {
      useSecretsStore.getState().applyEvent()
      return
    }

    // Память инстанса изменилась (`memory.updated`, инстансный канал шины,
    // ADR-107) — тот же путь и та же причина, что у `models.updated` выше:
    // память — ресурс инстанса, `sid` у события нет. Стор поднимает `revision`,
    // раздел «Память» перечитывает статус, факты и индексы без перезагрузки
    // страницы — и после мутации агента (`memory_write`), и после действий
    // другого админа в портале. Payload `{scope, action, id?}` сигналу не нужен;
    // условный поллинг `building`-индексов живёт в самом разделе и не зависит
    // от этого события.
    if (type === 'memory.updated') {
      useMemoryStore.getState().applyEvent()
      return
    }

    // Каталог пользователей инстанса изменился (`users.updated`, инстансный
    // канал шины, managed) — тот же путь и та же причина. Событие админское
    // (доставляется ADMIN/LEAD через `subscribeAll`): админ-панель
    // «Пользователи» перечитывает список без перезагрузки страницы.
    if (type === 'users.updated') {
      useUsersStore.getState().applyEvent()
      return
    }

    // Реестр webhooks инстанса изменился (`webhooks.updated`, инстансный канал
    // шины, ADR-052 этап II) — тот же путь и та же причина. Событие админское
    // (write-пути под ADMIN): раздел «Webhooks» перечитывает список подписок без
    // перезагрузки страницы — и после своей мутации в другом клиенте/вкладке, и
    // после тестовой доставки, которая обновляет `lastStatus`/`lastDeliveryAt`.
    // Payload `{subscriptionId?, action}` для перечитывания не нужен, секретов в
    // нём нет.
    if (type === 'webhooks.updated') {
      useWebhooksStore.getState().applyEvent()
      return
    }

    // Словари классификации изменились (`dictionaries.updated`, инстансный канал
    // шины, ADR-034/ADR-035) — тот же путь: словарь записан или сброшен в другом
    // клиенте. Секция «Словари» (`RoutingSettings`) перечитывает список; payload
    // `{category?, lang?, action}` сигналу не нужен, содержимого словаря в
    // событии нет.
    if (type === 'dictionaries.updated') {
      useDictionariesStore.getState().applyEvent()
      return
    }

    // Реестр пакетов расширений изменился (`packs.updated`, инстансный канал
    // шины, ADR-086 §5) — тот же путь и та же причина, что у `credentials.updated`
    // выше: пакет ставится в инстанс, а не в сессию, `sid` у события нет. Стор
    // поднимает `revision`: админ-раздел «Аддоны» (`AddonsSettings`)
    // перечитывает реестр установок и состав принесённых пакетом пайплайнов без
    // перезагрузки страницы — и после установки из CLI/другой вкладки, и после
    // подтверждения карантина в соседнем клиенте. Payload `{packName?, action}`
    // сигналу не нужен; манифеста и карты файлов в событии нет.
    if (type === 'packs.updated') {
      useAddonsStore.getState().applyEvent()
      // PROP-165: реестр паков читает и стор UI-панелей аддонов (`addon-panel`:
      // манифест панели — иконка/путь/скоуп, запись пака — адрес UI). Тот же
      // сигнал поднимает его `revision`, и потребитель перечитывает реестр.
      usePacksStore.getState().applyEvent()
      return
    }

    // Реестр плагинов слоя расширений изменился (`plugins.updated`, инстансный
    // канал шины, ADR-090) — тот же путь: плагин — ресурс инстанса, `sid` у
    // события нет. Стор поднимает `revision`; раздел «Плагины»
    // (`PluginsSettings`) перечитывает **и** список, **и** снимок политики слоя
    // (событие приходит и на её изменение — `action: 'policy'`). Payload
    // `{pluginName?, action}` сигналу не нужен: токенов, ключей и URL
    // источников установки в событии нет никогда (инвариант 13).
    if (type === 'plugins.updated') {
      usePluginsStore.getState().applyEvent()
      return
    }

    // Реестр сниппетов изменился (`snippets.updated`, инстансный канал шины,
    // ADR-126 §4) — тот же путь: сниппет — ресурс инстанса/проекта, `sid` у
    // события нет. Стор поднимает `revision`: редактор уровня
    // (`SnippetScopeEditor` в настройках, админ-разделе и панели проекта) и
    // `#`-пикер композера (`SnippetAutocomplete`) перечитывают свои списки без
    // перезагрузки страницы. Payload `{snippetId?, action}` сигналу не нужен;
    // текста сниппета и описания в событии нет.
    if (type === 'snippets.updated') {
      useSnippetsStore.getState().applyEvent()
      return
    }

    // Реестр приёма внешних событий изменился (`events.updated`, инстансный
    // канал шины, ADR-089) — тот же путь: привязки, их API-ключи и правила
    // маршрутизации — ресурс инстанса, `sid` у события нет. Стор поднимает
    // `revision`: раздел «События» (`EventsAdminSettings`) перечитывает список
    // привязок, секция правил (`EventRoutesSection`) — свои правила, карточки
    // `EventBindingKeys` — метаданные ключей; всё без перезагрузки страницы.
    // Payload `{action, bindingId?, routeId?}` сигналу не нужен; ни секрета
    // ключа, ни его хеша, ни id ключа в событии нет.
    if (type === 'events.updated') {
      useEventsStore.getState().applyEvent()
      return
    }

    // Идентичности пользователя изменились (`identities.updated`, инстансный
    // канал шины, ADR-089) — тот же путь: у идентичностей нет сессии. Стор
    // поднимает `revision`, панель профиля (`ProfileSettings`) перечитывает
    // свой список `GET /api/v2/me/identities`. Payload пуст по построению
    // (только `action`): `provider`/`externalId` — персональные данные, а канал
    // доставляется ещё и администраторам.
    if (type === 'identities.updated') {
      useIdentitiesStore.getState().applyEvent()
      return
    }

    if (!sid) return

    const scope = createSessionEventScope(event, { type, payload, sid, prevTurnEventAt })
    // ADR-162: проектный канал несёт только проектно-скоуповые события — их
    // разбирает группа сессии/проекта. Сессионные группы (`messages`/`turn`/
    // `stream`/`approvals`/`tools`) с `sid = 'project:<id>'` не работают, иначе
    // сессионные API получили бы канал вместо id сессии.
    if (projectChannel) {
      handleSessionEvents(scope)
      return
    }
    if (handleMessagesEvents(scope)) return
    if (handleTurnEvents(scope)) return
    if (handleStreamEvents(scope)) return
    if (handleApprovalEvents(scope)) return
    if (handleSessionEvents(scope)) return
    handleToolEvents(scope)
    } catch (e) {
      console.error('[TransportStore] Dispatcher error:', e, event)
    }
  }
}
