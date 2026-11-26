// PROP-145 «Ссылки из потребителей»: строки «Используется в» карточки секрета.
//
// Сервер (`GET /secrets/:id/refs`) перечисляет потребителей **группами**
// (`kind`): MCP-сервер, провайдер, SSH-ключ, вебхук, метрики, плагин, профиль
// прокси, сессии. UI собирает из плоского списка ссылок строки-группы: подпись
// группы — i18n-ключ `secrets.refs.kind.<kind>`, значение — имена ресурсов
// (сессии не перечисляются — у них показывается количество ссылок).
//
// Форма ответа расширяемая, поэтому разбор терпимый: неизвестный вид не роняет
// карточку (попадёт в группу «Прочее»), подпись читается из первого непустого
// поля-алиаса (`name`/`label`/`profile`), пустой ответ старого сервера (только
// `mcp`) читается тем же кодом.
//
// **Значений секретов здесь нет и быть не может**: на вход идут только
// публичные подписи ресурсов-потребителей и количества.
import type { VaultSecretRef } from '@/lib/api/synthApi'

/** Виды потребителей в порядке показа (коннекторы → инфраструктура → сессии). */
export const SECRET_REF_KINDS = [
  'mcp',
  'provider',
  'sshKey',
  'webhook',
  'metrics',
  'plugin',
  'proxy',
  'session',
] as const

/** Вид потребителя, известный UI. */
export type SecretRefKind = (typeof SECRET_REF_KINDS)[number]

/** Группа для ссылок, вид которых UI ещё не знает (сервер расширил список). */
export const SECRET_REF_KIND_OTHER = 'other'

/** Вид группы в готовой строке: известный либо `other`. */
export type SecretRefLineKind = SecretRefKind | typeof SECRET_REF_KIND_OTHER

/** Строка блока «Используется в»: одна группа потребителей. */
export interface SecretRefLine {
  kind: SecretRefLineKind
  /** Подписи ресурсов (имя/метка/профиль) — по одной на потребителя, без повторов. */
  names: string[]
  /** Сколько ссылок в группе (сессии показываются только числом). */
  count: number
}

/** Известен ли вид UI; неизвестный → `other` (карточка не падает). */
function normalizeKind(value: unknown): SecretRefLineKind {
  return typeof value === 'string' && (SECRET_REF_KINDS as readonly string[]).includes(value)
    ? (value as SecretRefKind)
    : SECRET_REF_KIND_OTHER
}

/**
 * Первая непустая подпись потребителя (алиасы разных групп: `name`/`label`/
 * `profile`). Заголовок сессии (`title`) сюда не входит осознанно: сессии в UI
 * не перечисляются.
 */
function nameOf(ref: VaultSecretRef): string {
  const candidates = [ref.name, ref.label, ref.profile]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return ''
}

/**
 * Строки «Используется в» из ответа `/secrets/:id/refs`.
 *
 * Группы идут в каноническом порядке `SECRET_REF_KINDS` (неизвестные — в конце),
 * имена внутри группы — в порядке ответа без повторов. Пустой список ссылок даёт
 * пустой результат: карточка покажет «Ссылок нет».
 */
export function buildSecretRefLines(refs: readonly VaultSecretRef[]): SecretRefLine[] {
  const byKind = new Map<SecretRefLineKind, SecretRefLine>()

  for (const raw of refs) {
    if (raw === null || typeof raw !== 'object') continue
    const ref = raw
    const kind = normalizeKind(ref.kind)
    const line = byKind.get(kind) ?? { kind, names: [], count: 0 }
    line.count += 1
    // Сессии в UI не перечисляются (в ответе их может быть сотни) — только счётчик.
    if (kind !== 'session') {
      const name = nameOf(ref)
      if (name !== '' && !line.names.includes(name)) line.names.push(name)
    }
    byKind.set(kind, line)
  }

  const order: readonly SecretRefLineKind[] = [...SECRET_REF_KINDS, SECRET_REF_KIND_OTHER]
  return order.flatMap((kind) => {
    const line = byKind.get(kind)
    return line ? [line] : []
  })
}

/**
 * Значение строки для показа: имена через запятую, а для группы без подписей
 * (сессии, либо вид, у которого сервер не прислал имя) — количество.
 */
export function secretRefLineValue(line: SecretRefLine): string {
  if (line.kind === 'session' || line.names.length === 0) return String(line.count)
  return line.names.join(', ')
}
