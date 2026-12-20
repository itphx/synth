/**
 * Heartbeat'а пула для живого терминала (PROP-135): расчёт интервала.
 *
 * ## Зачем
 *
 * Пул исполнителей живёт по **своему** idle-таймауту (`provisioner.idleTimeoutMs`:
 * дефолт 15 минут, на test — 10 минут), а терминал — по своему
 * (`terminal.idleMinutes`, дефолт 2 дня). Терминал без единой команды — это
 * «пустой» пул с точки зрения provisioner'а: тот снимает его вместе с PTY, и
 * терминал умирает, хотя пользователь его не закрывал.
 *
 * Heartbeat закрывает разрыв: пока терминал жив, control plane периодически
 * сообщает provisioner'у об активности пула (`ExecutionPort.touch`).
 *
 * ## Интервал
 *
 * Рекомендуемый интервал порт сообщает сам (`ExecutionPort.touchIntervalMs` —
 * 1/3 idle-таймаута пула для скоупа его ключа): так heartbeat с запасом
 * опережает снятие пула и не гоняется с idle-таймаутом. Порт интервал не
 * сообщил (нет поля/провайдер без лимитов) — фоллбэк `TERMINAL_KEEPALIVE_MS`
 * (5 минут); тогда `provisioner.idleTimeoutMs` должен быть больше 5 минут.
 *
 * ## Простой терминала
 *
 * Heartbeat **не** продлевает простой терминала: `lastActivityAt` он не
 * трогает — иначе 2-дневный idle не наступил бы никогда.
 */

/** Период heartbeat'а пула по умолчанию, мс (5 минут). */
export const TERMINAL_KEEPALIVE_MS = 5 * 60_000;

/** Интервал heartbeat'а пула: `touchIntervalMs` порта (положительное число), иначе 5 мин. */
export function keepaliveIntervalMs(port: { readonly touchIntervalMs?: number }): number {
  const value = port.touchIntervalMs;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  return TERMINAL_KEEPALIVE_MS;
}
