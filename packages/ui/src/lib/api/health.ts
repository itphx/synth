// health: домен API v2 (ADR-095) — объект `healthApi` и его DTO.

import { BASE_URL, fetchJSON } from './base'

/** Health — лёгкая проверка; зависший ответ не должен ждать общий дедлайн. */
const HEALTH_TIMEOUT_MS = 5_000

/**
 * Блок `storage` в health (ADR-098, A1/A2). Поля **аддитивны** к прежнему
 * контракту `{status, version, time}`:
 *
 * - в норме — `{degraded: false}` либо просто `{backend, state: 'ok'}`;
 * - в деградации (`status: 'degraded'`) — `degraded: true` + `backend`,
 *   `fallbackDir`, `reason`, `since`, `restartRequired`, `autoRecovery: false`;
 * - в явном режиме восстановления — дополнительно `recovery: true`
 *   (сервис работает на файловом фоллбеке, только чтение);
 * - при живом обрыве БД — `state: 'disconnected'` + `since`/`lastOkAt`.
 *
 * Опциональность всех полей намеренная: старый сервер их не отдаёт, и клиент
 * обязан работать без них (нормализация — `stores/storageHealthStore.ts`).
 */
export interface HealthStorageBlock {
  /** Хранилище деградировано (сервис работает в аварийном режиме). */
  degraded?: boolean
  /** Явный режим восстановления: данные исходного backend'а недоступны, чтение. */
  recovery?: boolean
  /**
   * Фактический backend хранения: `postgres` | `file` | `file-fallback`
   * (`file-fallback` — аварийный файловый каталог вместо недоступной БД).
   */
  backend?: string
  /** Каталог файлового фоллбека (диагностика: где искать «потерянные» записи). */
  fallbackDir?: string
  /** Причина недоступности (текст сервера — сеть/креды/схема). */
  reason?: string
  /** ISO-метка начала текущего состояния. */
  since?: string
  /** Состояние живого соединения с хранилищем (`ok` | `disconnected`, A2). */
  state?: string
  /** ISO-метка последнего успешного обращения к хранилищу (A2). */
  lastOkAt?: string
  /** Возврат к исходному backend'у требует перезапуска инстанса. */
  restartRequired?: boolean
  /** Автоматического возврата к БД нет (решение ADR-098). */
  autoRecovery?: boolean
}

/**
 * Состояние инстанса в `/health`.
 *
 * Известные значения — `healthy` | `degraded`; объединение с `string` оставлено
 * осознанно: клиент обязан пережить **будущие/старые** значения сервера (нормализация
 * в `stores/storageHealthStore.ts` трактует неизвестное как `healthy`, а не как
 * «хранилище сломано»). Сужение до двух литералов заставляло бы любой серверный
 * статус превращать в ошибку типа на клиенте.
 */
export type HealthStatus = 'healthy' | 'degraded' | (string & {})

/**
 * Ответ `GET /health` (и `/api/v2/health`).
 *
 * `status` — `healthy` в норме, `degraded` в деградации/восстановлении (ADR-098).
 */
export interface HealthResponse {
  status: HealthStatus
  version: string
  time: string
  startedAt?: string
  build?: string
  /** ADR-098: состояние хранилища (аддитивно). */
  storage?: HealthStorageBlock
}

export const healthApi = {
  /**
   * Публичный health-эндпоинт (без auth): проверка версии сервера на клиенте.
   * `build` — идентификатор сборки (аддитивно, ADR: PWA обновление); пусто —
   * неизвестен, тогда клиент сравнивает semver.
   *
   * С A3 по этому ответу ещё и определяется состояние хранилища
   * (`stores/storageHealthStore.ts`): опрос раз в
   * `STORAGE_HEALTH_POLL_INTERVAL_MS` + мгновенный refresh по событиям.
   */
  async getHealth(): Promise<HealthResponse> {
    return fetchJSON<HealthResponse>(`${BASE_URL}/health`, { timeoutMs: HEALTH_TIMEOUT_MS })
  },

  async checkUpdate(): Promise<{ currentVersion: string; latestVersion: string; hasUpdate: boolean; checkedAt: string }> {
    return fetchJSON(`${BASE_URL}/updates/check`)
  },
}
