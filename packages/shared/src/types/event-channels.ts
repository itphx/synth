// Каналы шины событий (ADR-162): сессионные, инстансный, личный и **проектный**.
//
// Проектный канал `project:<projectId>` — единственный адрес проектно-скоуповых
// событий (журнал/инварианты/план/worktree/пайплайн/файлы/удаление проекта).
// Раньше каждое такое событие публиковалось отдельной копией в канал **каждой**
// сессии проекта: на проекте с сотнями сессий одна мутация давала сотни
// одинаковых каналов, а UI на каждый кадр перечитывал проект заново (подвисание).
// Правило (инвариант 27): проектное событие публикуется один раз в канал
// проекта, а клиент подписывается на каналы видимых ему проектов.
//
// Модуль browser-safe: helpers используют и ядро/backend, и UI.

/** Префикс канала проекта в шине событий. */
export const PROJECT_EVENT_CHANNEL_PREFIX = 'project:'

/** Канал проекта: единственный адрес проектно-скоуповых событий. */
export function projectEventChannel(projectId: string): string {
  return `${PROJECT_EVENT_CHANNEL_PREFIX}${projectId}`
}

/**
 * Канал — проектный (`project:<id>`)?
 *
 * Учитывает и гибридный префикс `remote:` (`remote:project:<id>`): в гибриде
 * события удалённого backend приходят в локальную шину с переписанным id
 * (ADR-042), канал проекта сохраняет природу «проектный канал».
 */
export function isProjectEventChannel(channel: string): boolean {
  if (!channel) return false
  if (channel.startsWith(PROJECT_EVENT_CHANNEL_PREFIX)) {
    return channel.length > PROJECT_EVENT_CHANNEL_PREFIX.length
  }
  if (channel.startsWith('remote:')) {
    const rest = channel.slice('remote:'.length)
    return rest.startsWith(PROJECT_EVENT_CHANNEL_PREFIX)
      && rest.length > PROJECT_EVENT_CHANNEL_PREFIX.length
  }
  return false
}

/**
 * id проекта из канала проекта (`project:<id>` / `remote:project:<id>`).
 *
 * Гибридный канал возвращает `remote:<id>` — ровно то значение `project_id`,
 * которое UI получает в payload события (id удалённых сущностей не смешиваются,
 * ADR-042). Не проектный канал → `null`.
 */
export function projectIdOfEventChannel(channel: string): string | null {
  if (!isProjectEventChannel(channel)) return null
  const remote = channel.startsWith('remote:')
  const body = remote ? channel.slice('remote:'.length) : channel
  const id = body.slice(PROJECT_EVENT_CHANNEL_PREFIX.length)
  return remote ? `remote:${id}` : id
}
