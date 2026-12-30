/**
 * PROP-165 §3: санитизация форвард-заголовков прокси UI-панелей аддонов
 * (`X-Synth-User`/`X-Synth-Roles`/`X-Synth-Theme`): только видимые ASCII
 * (0x20–0x7e), не-ASCII отбрасывается или percent-кодируется — `Headers.set`
 * не бросает `TypeError` (не 500).
 */

/** Только видимые ASCII-символы (0x20–0x7e)? */
function isVisibleAscii(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

/**
 * Значение заголовка: только видимые ASCII (0x20–0x7e), одна строка, ≤200.
 * Не-ASCII отбрасывается — `Headers.set` не бросает `TypeError` (не 500).
 */
export function sanitizeHeaderValue(value: unknown): string {
  if (typeof value !== 'string') return '';
  let out = '';
  for (const ch of value) {
    if (isVisibleAscii(ch)) out += ch;
  }
  return out.trim().slice(0, 200);
}

/** Значение из query для `X-Synth-*`: charset `[A-Za-z0-9._:-]{1,200}`, иначе пусто. */
export function queryHeaderValue(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(value) ? value : '';
}

/**
 * `X-Synth-User`: ASCII-безопасное имя пользователя. Не-ASCII username
 * percent-кодируется (≤200), битое кодирование → fallback на `id` (только
 * ASCII); не-ASCII `id` отбрасывается — заголовок не ставится, не 500.
 */
export function userHeaderValue(user: { id?: string; username?: string } | undefined): string {
  const pick = (raw: unknown, percent: boolean): string => {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (isVisibleAscii(trimmed)) return trimmed.slice(0, 200);
    if (!percent) return '';
    try {
      return encodeURIComponent(trimmed).slice(0, 200);
    } catch {
      return '';
    }
  };
  return pick(user?.username, true) || pick(user?.id, false);
}
