import { useAgentsStore } from '../../agentsStore'
import { useChatStore, withServerTime } from '../../chatStore'
import { useFilesStore } from '../../filesStore'
import { useGitStore } from '../../gitStore'
import { useInstructionsStore } from '../../instructionsStore'
import { useNotificationStore } from '../../notificationStore'
import { usePipelinesStore } from '../../pipelinesStore'
import { useProjectLogStore } from '../../projectLogStore'
import { useProjectsStore } from '../../projectsStore'
import { useProvidersStore } from '../../providersStore'
import { mergeSession, useSessionsStore } from '../../sessionsStore'
import { useUserSettingsStore } from '../../userSettingsStore'
import { useUIStore } from '../../useUIStore'
import { useWorktreesStore } from '../../worktreesStore'
import { applyHistoryPage, mergeServerMessages } from '../history'
import { forgetLiveRestoreThrottle, restoreLiveTurnFromSession } from '../live-turn'
import { forgetQueueReconcile } from '../queue'
import { closeTurnIfServerIdle, isQueueStoppedByServer, isQueueStoppedCleared, isServerIdleSnapshot, lastTurnOutcomeOfPatch, refreshSessionFromApi, scheduleGitRefresh, scheduleTreeRefresh, serverSaysTurnRunning } from './support'
import { MESSAGES_PAGE_LIMIT } from '@/lib/api/messages'
import { synthApi } from '@/lib/api/synthApi'
import { forgetChatScroll } from '@/lib/chatScrollMemory'
import type { MessageData } from '../../chatStore'
import type { SessionEventScope } from './context'
import type { SessionData } from '@/lib/api/synthApi'

// События сессии и проекта: сводка сессии (`session.updated` — **без
// истории**, ADR-148), перенос/архив/удаление, план и ToDo, контекст, workspace,
// проектные события, персональные настройки. Вынесено из `transportStore.ts`
// (ADR-095, шаг T4); тела обработчиков перенесены дословно (`break` → `return true`).
//
// Контракт группы: кадр своего семейства обработан → `true`; чужой кадр →
// `false` (диспетчер пробует следующую группу). Семейства не пересекаются,
// поэтому порядок групп в `dispatcher/index.ts` на поведение не влияет.

export function handleSessionEvents(scope: SessionEventScope): boolean {
  const { type, payload, sid } = scope
  const { resetQueueStalled, setSummarizationPending, setFinalStreamError } = scope.chat

  switch (type) {
      case 'context.sticky_note_added': {
        const noteId = payload.note_id as string | undefined
        if (noteId) {
          synthApi.getStickyNotes(sid).then((r) => {
            useChatStore.getState().setStickyNotes(sid, r.notes)
          }).catch(() => {})
        }
        return true
      }

      case 'context.sticky_note_updated':
      case 'context.sticky_note_deleted': {
        synthApi.getStickyNotes(sid).then((r) => {
          useChatStore.getState().setStickyNotes(sid, r.notes)
        }).catch(() => {})
        return true
      }

      // ADR-069 §9.3: проектные инструкции загружены (initial/lazy) — обновляем
      // снимок прозрачности для индикатора в правой панели.
      case 'context.instructions_loaded': {
        void useInstructionsStore.getState().load(sid)
        return true
      }

      case 'session.updated': {
        const patch = payload as Record<string, unknown>
        useSessionsStore.setState((s) => ({
          sessions: s.sessions.map((sess) =>
            sess.id === sid
              ? mergeSession(sess, { ...sess, ...patch } as SessionData)
              : sess,
          ),
        }))
        if (patch.summarization_pending === false) {
          setSummarizationPending(sid, false)
        }
        if (typeof patch.name === 'string' && patch.name) {
          useUIStore.getState().updateTabTitle(`chat-${sid}`, patch.name)
        }
        // ADR-118 §5: серверный `activity` — **источник истины** для закрытия
        // хода. Терминальное событие хода может не дойти или не примениться
        // (несовпадение `turnId`/`stream_id`), тогда локальный `streaming`
        // моргает бесконечно. `idle` + пустой `status.blocked` — сервер говорит,
        // что хода нет: закрываем зависший ход (защита от гонки — окно грации
        // `TURN_START_GRACE_MS` в `closeTurnIfServerIdle`).
        // `session.updated` без `activity` (большинство публикаций — точечные
        // флаги) ничего не закрывает: решает `activity`.
        closeTurnIfServerIdle(sid, patch)
        // ADR-118 §5 (репорт): **снимок говорит «ход идёт»** — обратный случай.
        // Патч `session.updated` — полная сводка сессии (в ней `current_stream`
        // со снимком `live`, `activity`, `status.blocked`). Журнал событий живёт
        // в памяти процесса: после рестарта `turn.started`/`step.started` не
        // приходят повторно, и продолженный ход стримит «в пустоту» — ни блока
        // ответа, ни шапки шага, а дельты отбрасываются (`ensureLiveMessage` →
        // `undefined`, локального хода нет). Локального хода нет — восстанавливаем
        // его по снимку; идущий ход не перетираем (функция идемпотентна).
        if (serverSaysTurnRunning(patch)) {
          const local = useChatStore.getState().turnBySession[sid]
          if (!local || local.status !== 'streaming') restoreLiveTurnFromSession(sid, patch)
        }
        // Сервер авторитетнее клиентского «очередь стоит» (ADR-118 §1).
        // Клиентский флаг `queueBySession[sid].isStalled` ставится событиями
        // (`queue.stalled`/`questionasked`) и снимается только отдельными
        // событиями — при их отсутствии он «залипает» и красит/моргает точку в
        // дереве вечно (репорт владельца). Снимаем его по **серверному** снимку:
        //   - `status.queue_stopped === false` — сервер прямо говорит «не стоим»;
        //   - `activity.idle` + пустой `status.blocked` — хода нет, стоять нечему
        //     (но только если снимок сам не говорит «очередь остановлена»).
        //
        // Отсутствие поля — не сигнал (патч может быть частичным): трогаем флаг
        // только по явному снимку.
        if (
          isQueueStoppedCleared(patch)
          || (isServerIdleSnapshot(patch) && !isQueueStoppedByServer(patch))
        ) {
          resetQueueStalled(sid)
        }
        // Плашка финальной ошибки согласована с **durable-исходом** последнего
        // хода: серверный снимок говорит «ход закончился не ошибкой» —
        // клиентское состояние устарело (ход продолжился, «Стоп», лимит,
        // пустой ответ не воспроизвёлся). Реагируем только на
        // **присутствующее** поле `status.last_turn`: частичные патчи
        // (точечные флаги) об исходе хода не высказываются.
        {
          const durableOutcome = lastTurnOutcomeOfPatch(patch)
          if (durableOutcome !== undefined && durableOutcome !== 'error') {
            setFinalStreamError(sid, null)
          }
        }
        return true
      }

      // ADR-040: сессия перенесена между проектами (PATCH /sessions/:id или
      // project_create/project_attach от агента). Локально патчим project_id,
      // догружаем сессию (план/workspace/plan_approved сброшены), перечитываем
      // список проектов (новый проект может отсутствовать в сторе) и дерево Files.
      case 'session.moved': {
        const projectId = (payload.project_id as string | null | undefined) ?? null
        useSessionsStore.setState((s) => ({
          sessions: s.sessions.map((sess) =>
            sess.id === sid ? { ...sess, project_id: projectId } : sess,
          ),
        }))
        refreshSessionFromApi(sid)
        // Список проектов мог измениться (сессия приехала из проекта, которого
        // нет в сторе), а состав списка сессий — тем более: перечитываем оба
        // склеенно, одной парой запросов (см. `scheduleTreeRefresh`).
        scheduleTreeRefresh()
        if (projectId) void useFilesStore.getState().refreshProject(projectId)
        return true
      }

      // История сессии очищена (`POST /sessions/:id/clear`): на сервере остались
      // только закреплённые сообщения, очередь и счётчики сброшены. Снимок здесь
      // **авторитетен** — `setMessages`, а не мерж: защита активного хода
      // (`mergeServerMessages`) оставила бы удалённые сообщения в ленте.
      case 'session.messages.cleared': {
        void (async () => {
          try {
            const r = await synthApi.getSessionMessages(sid, { limit: MESSAGES_PAGE_LIMIT })
            // Части сообщений, которых нет в новом снимке, больше не нужны
            // (их id уже не отрисуются). Части живого хода (оставшиеся в снимке)
            // не трогаем.
            const previous = useChatStore.getState().messagesBySession[sid] ?? []
            const nextIds = new Set(r.messages.map((m) => m.id).filter((id): id is string => !!id))
            const removedIds = previous
              .map((m) => m.id)
              .filter((id): id is string => !!id && !nextIds.has(id))
            if (removedIds.length > 0) {
              useChatStore.setState((s) => {
                const sessionParts = s.partsBySession[sid]
                if (!sessionParts) return s
                const nextParts = { ...sessionParts }
                let changed = false
                for (const id of removedIds) {
                  if (!nextParts[id]) continue
                  delete nextParts[id]
                  changed = true
                }
                if (!changed) return s
                return { partsBySession: { ...s.partsBySession, [sid]: nextParts } }
              })
            }
            useChatStore.getState().setMessages(sid, r.messages.map(withServerTime))
            // История очищена — курсор пагинации удаляется, а затем берётся из
            // свежего снимка: иначе в смонтированной вкладке кнопка «Загрузить
            // старые» не вернулась бы, даже когда старые сообщения есть.
            useChatStore.getState().clearHistoryPage(sid)
            applyHistoryPage(sid, r)
            useChatStore.getState().clearQueueState(sid)
            useChatStore.getState().setQueueCounts(sid, 0, 0)
          } catch {
            // Сеть недоступна — очистка останется до следующего refresh истории.
          }
        })()
        return true
      }

      // Сообщения из другой сессии скопированы (`POST /sessions/:id/messages/merge`).
      // Payload — **только добавленные** сообщения, а не полный снимок истории:
      // поэтому incoming сводится с уже показанной лентой (иначе семантика
      // «снимок — источник состава» удалила бы остальные сообщения).
      case 'session.messages.merged': {
        const incoming = Array.isArray(payload.messages)
          ? (payload.messages as MessageData[])
          : null
        if (incoming) {
          const current = useChatStore.getState().messagesBySession[sid] ?? []
          mergeServerMessages(sid, [...current, ...incoming])
          return true
        }
        // Старое ядро не прислало сообщения — перечитываем полную историю.
        void (async () => {
          try {
            const r = await synthApi.getSessionMessages(sid, { limit: MESSAGES_PAGE_LIMIT })
            applyHistoryPage(sid, r)
          } catch {
            // История — уточнение; живое состояние ленты не затираем.
          }
        })()
        return true
      }

      // `session.reference.added/removed` осознанно не обрабатываются: вкладка
      // «Ссылки» перечитывает список при открытии, live-обновление не требуется.

      // План утверждён (ADR-039): план живёт в проекте (project.plan), событие
      // plan.approved несёт только session_id/project_id — достаточно полного
      // refresh сессии (план проекта рендерится во вкладке «Проект» отдельно).
      case 'plan.approved': {
        refreshSessionFromApi(sid)
        return true
      }

      // План проекта изменён (PROP-054): событие идёт в каналы **всех** сессий
      // проекта с payload `{ project_id, version }`. Перечитываем **деталь**
      // проекта (`getProject`), а не список: список — сводки без `plan`, он
      // затирал бы открытую панель «Проект».
      case 'plan.updated': {
        const explicitProjectId = payload.project_id as string | null | undefined
        const projectId =
          explicitProjectId
          || useSessionsStore.getState().sessions.find((sess) => sess.id === sid)?.project_id
          || undefined
        if (projectId) void useProjectsStore.getState().getProject(projectId)
        refreshSessionFromApi(sid)
        return true
      }

      // ADR-089: внешнее событие материализовано в сессию (ingress). Данные
      // сессии могли измениться — полный refresh; сами изменения приходят
      // отдельными событиями очереди/сообщений.
      case 'event.routed': {
        refreshSessionFromApi(sid)
        return true
      }

      // fs.changed: ядро опубликовало после успешного мутирующего тула.
      // Обновляем дерево Files (debounce) и реестр Git-вкладки. project_id
      // берём из payload, с fallback на проект сессии.
      case 'fs.changed': {
        const explicitProjectId = payload.project_id as string | null | undefined
        const projectId = explicitProjectId
          || useSessionsStore.getState().sessions.find((sess) => sess.id === sid)?.project_id
          || undefined
        if (!projectId) return true
        const scope = payload.scope === 'file' ? 'file' : 'all'
        const paths = Array.isArray(payload.paths) ? (payload.paths as string[]) : undefined
        const workspaceChanged = Boolean(payload.workspace_changed)
        const op = payload.op === 'write' || payload.op === 'delete' || payload.op === 'mkdir' || payload.op === 'move'
          ? payload.op
          : undefined
        const from = typeof payload.from === 'string' ? payload.from : undefined
        const to = typeof payload.to === 'string' ? payload.to : undefined
        // `op:'move'` (execute_shell `mv`/`git mv`): синхронно, до debounce,
        // перемапливаем ключи поддерева (включая черновики) и открытые вкладки —
        // иначе активный редактор успеет перечитать диск по старому/новому пути
        // и потерять несохранённые правки. Порядок: дерево → вкладки → refresh.
        if (op === 'move' && from && to) {
          useFilesStore.getState().remapPath(projectId, from, projectId, to)
          useUIStore.getState().remapFileTabs(projectId, from, projectId, to)
        }
        useFilesStore.getState().scheduleRefresh(projectId, { scope, paths, workspaceChanged, op })
        scheduleGitRefresh(projectId)
        // ADR-114: изменение структуры каталогов (worktree) — тот же проект.
        useWorktreesStore.getState().applyEvent('fs.changed', { ...payload, project_id: projectId })
        return true
      }

      // Сущность пайплайна проекта изменилась (`pipeline.updated`, ADR-101
      // авторство × ADR-118, инвариант 27): создан/сохранён черновик,
      // опубликована версия, пайплайн удалён или инстанцирован из шаблона.
      // Событие идёт в каналы **сессий проекта**, поэтому проект берём из
      // payload, а не из `sid`: инвалидируется ровно затронутый проект —
      // список в левой панели («Пайплайны») перечитывается без перезагрузки
      // страницы, чужие проекты не трогаются. Прогоны сюда не относятся: у них
      // свои `pipeline.run.*` (инстансный канал, разбираются выше).
      case 'pipeline.updated': {
        const projectId = payload.projectId as string | undefined
        if (!projectId) return true
        usePipelinesStore.getState().invalidateProject(projectId)
        return true
      }

      // Проект изменён тулами (project_update/workspace_set/repo_*) или
      // журналом/инвариантами (PROP-054, `kind: 'log' | 'invariants'`).
      //
      // Перечитываем **деталь** проекта (`getProject`), а не список: список —
      // сводки без `plan`, он затирал бы открытую панель «Проект». Журнал
      // обновляется отдельно — он вынесен из детали (`GET /projects/:id/log`).
      case 'project.updated': {
        const projectId = payload.project_id as string | undefined
        const kind = payload.kind as string | undefined
        if (!projectId) return true
        void useFilesStore.getState().refreshProject(projectId)
        // п.13: LLM-скоуп проекта (`llm`: дефолтный агент/модель и allowlist)
        // меняется этим же событием (`kind: 'updated'`). Кеши каталога модели и
        // реестра агентов в контексте проекта устарели — иначе селекты в чате
        // предлагали бы роль/пару, которую приём промпта отклонит `403`.
        // `invalidateProjectCatalog` без аргумента сбрасывает все проектные
        // каталоги (событие каталога); здесь адресно — только этот проект.
        useProvidersStore.getState().invalidateProjectCatalog(projectId)
        useAgentsStore.getState().invalidateProject(projectId)
        if (kind === 'log') {
          useProjectLogStore.getState().applyEvent('project.updated', { project_id: projectId, kind })
        }
        void useProjectsStore.getState().getProject(projectId).then((project) => {
          if (!project) return
          void useGitStore.getState().loadRepos(projectId, project.repos ?? null)
        }).catch(() => {})
        if (kind === 'access') {
          // ADR-140 Ф2: состав доступа изменился — списки проектов и сессий
          // зависят от него (сессии проекта появляются/исчезают), перечитываем.
          // Серия таких событий (по участнику/проекту) даёт **одну** пару
          // запросов — окно `TREE_REFRESH_DEBOUNCE_MS`.
          scheduleTreeRefresh()
        }
        if (kind === 'archive' || kind === 'unarchive') {
          // PROP-154: архив проекта каскадно меняет `archived_at` у всех его
          // сессий, но per-session события при каскаде не шлются (решение
          // владельца — один `project.updated` вместо шторма `session.updated`).
          // Значит, кроме проекта, изменился и состав списка сессий: без
          // перечитывания дерево показывало бы живой проект с «замороженными»
          // строками (или наоборот). Неизвестные `kind` по-прежнему ничего не
          // трогают — добавление новых видов события списки не ломает.
          // Каскад даёт серию событий (проект + его сессии) — перечитываем
          // одним окном `TREE_REFRESH_DEBOUNCE_MS`, а не N парами запросов.
          scheduleTreeRefresh()
        }
        return true
      }

      // Проект удалён (`DELETE /projects/:id`): событие приходит в канал каждой
      // его сессии до удаления. Локально убираем проект, его сессии, чат-вкладки
      // и состояние лент (API не вызываем — сервер уже удалил).
      case 'project.deleted': {
        const projectId = payload.project_id as string | undefined
        if (!projectId) return true
        useProjectsStore.setState((s) => ({
          projects: s.projects.filter((p) => p.id !== projectId),
        }))
        const sessionIds = useSessionsStore.getState().sessions
          .filter((sess) => sess.project_id === projectId)
          .map((sess) => sess.id)
        for (const sessionId of sessionIds) {
          useUIStore.getState().closeTab(`chat-${sessionId}`)
          useChatStore.getState().clearSession(sessionId)
        }
        useSessionsStore.setState((s) => ({
          sessions: s.sessions.filter((sess) => sess.project_id !== projectId),
        }))
        return true
      }

      // PROP-154 (Ф2): per-user настройки UI изменились (личный канал пользователя).
      // Списки «Избранного» и режим сортировки дерева обновляются у всех клиентов
      // этого пользователя; событие приходит после PUT /user-settings и после
      // toggle на другом клиенте. Транспорта нет — store перечитывает после toggle.
      case 'user_settings.updated': {
        useUserSettingsStore.getState().applyEvent(payload)
        return true
      }

      // Todo обновлён (todo_write/todo_add/todo_update/todo_delete): точечный
      // patch из payload. Полный refresh сессии здесь **не нужен** и был бы
      // вреден: он затирал бы локальные правки и тянул лишний запрос.
      case 'todos.updated': {
        const patch = payload as Record<string, unknown>
        const sessionPatch: Record<string, unknown> = {}
        if (patch.todos !== undefined) sessionPatch.todos = patch.todos
        if (patch.mode !== undefined) sessionPatch.mode = patch.mode
        if (Object.keys(sessionPatch).length > 0) {
          useSessionsStore.setState((s) => ({
            sessions: s.sessions.map((sess) =>
              sess.id === sid ? { ...sess, ...sessionPatch } : sess,
            ),
          }))
        }
        return true
      }

      case 'session.created':
      case 'session.fork.created': {
        const session = { ...(payload as unknown as SessionData) }
        if (session.id && !session.origin) {
          // Гибрид: события удалённого backend приходят через RemoteEventBridge с
          // переписанным id (remote:<...>), но без поля origin — восстанавливаем его,
          // чтобы бейдж/фильтры дерева не теряли мир сессии.
          session.origin = session.id.startsWith('remote:') ? 'remote' : 'local'
        }
        if (session.id) {
          useSessionsStore.setState((s) => ({
            sessions: [session, ...s.sessions],
            total: s.total + 1,
          }))
        }
        return true
      }

      case 'session.deleted': {
        const deletedId = (payload.session_id as string) || sid
        useSessionsStore.setState((s) => ({
          sessions: s.sessions.filter((sess) => sess.id !== deletedId),
          total: Math.max(0, s.total - 1),
        }))
        useUIStore.getState().closeTab(`chat-${deletedId}`)
        // Позиция прокрутки удалённой сессии больше не понадобится.
        forgetChatScroll(deletedId)
        // Метка «просмотрено» больше некому соответствовать: ключ исхода
        // удалённой сессии не совпадёт ни с одной живой, но карта
        // персистится — забываем запись.
        useNotificationStore.getState().clearSessionAcked(deletedId)
        // Запрос за текстами строк очереди в полёте — служебная карта на
        // сессию: у удалённой она уже никогда не понадобится.
        forgetQueueReconcile(deletedId)
        // Карта троттла самолечения живого хода — служебная так же: у удалённой
        // сессии она уже никогда не понадобится.
        forgetLiveRestoreThrottle(deletedId)
        return true
      }

  }

  return false
}
