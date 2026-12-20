/**
 * Отображаемые имена авторов реплик для окна шкалы ленты.
 *
 * В сообщении `author` — логин (в standalone — `local`/`user`). В окне шкалы
 * показываем **имя пользователя**:
 * - свой автор — из профиля (`profile.display_name`), иначе логин;
 * - чужой — из каталога пользователей (`GET /users/directory`, если инстанс
 *   объявляет `features.users`), иначе логин.
 */
import { synthApi } from '@/lib/api/synthApi'
import { useAuthStore } from '@/stores/authStore'

/** `username → display_name` (каталог грузится один раз на жизнь страницы). */
let directoryPromise: Promise<Record<string, string>> | null = null

/** Загрузить каталог пользователей (кэш на модуль; ошибка → пустая карта). */
export function loadAuthorDirectory(): Promise<Record<string, string>> {
  if (!directoryPromise) {
    directoryPromise = synthApi
      .getDirectory({ limit: 200 })
      .then((page) => {
        const map: Record<string, string> = {}
        for (const user of page.users ?? []) {
          const name = typeof user.display_name === 'string' ? user.display_name.trim() : ''
          if (!name || !user.username) continue
          map[user.username] = name
          map[user.username.toLowerCase()] = name
        }
        return map
      })
      .catch(() => {
        // Каталог недоступен — показываем логин; следующая попытка при новом монтировании.
        directoryPromise = null
        return {}
      })
  }
  return directoryPromise
}

/** Сброс кэша каталога (тесты). */
export function resetAuthorDirectoryForTests(): void {
  directoryPromise = null
}

/**
 * Имя автора для показа: свой — из профиля, чужой — из каталога (`directory`),
 * иначе — логин как есть.
 */
export function resolveAuthorDisplayName(
  author: string | undefined,
  directory: Record<string, string>,
): string | undefined {
  if (!author) return undefined
  const normalized = author.trim().toLowerCase()
  if (!normalized) return undefined
  const { user, profile } = useAuthStore.getState()
  const username = user?.username
  const isOwn =
    normalized === 'local' ||
    normalized === 'user' ||
    (typeof username === 'string' && username.length > 0 && normalized === username.toLowerCase())
  if (isOwn) return profile?.display_name || directory[normalized] || username || author
  return directory[author] ?? directory[normalized] ?? author
}
