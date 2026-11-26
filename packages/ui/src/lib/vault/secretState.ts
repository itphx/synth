// ADR-151: состояние записи vault — **чистые** правила UI (без React и сети).
//
// Состояние (`pending`/`active`/`expired`/`revoked`) приходит готовым в
// метаданных (`VaultSecretMeta.state`) — его считает сервер, клиент не
// складывает `expiresAt`/`revokedAt` и «материал есть» сам. Здесь живёт то, что
// из состояния следует **в интерфейсе**: подпись и цвет бейджа, подсказка и
// набор допустимых действий карточки. Один модуль — одно правило: карточка
// (`SecretCard`) и инвентарь (`SecretsInventory`) не расходятся в смыслах.
//
// Значений секретов здесь нет и быть не может: на вход идут только метаданные.
import { VAULT_SECRET_STATES, type VaultSecretState } from '@itphx/synth-shared/types'

/**
 * Подписи состояний: смысл передаётся **текстом** — цвет бейджа только
 * дополняет его (не единственный носитель информации).
 */
export const STATE_LABEL_KEYS: Record<VaultSecretState, string> = {
  pending: 'secrets.state.pending',
  active: 'secrets.state.active',
  expired: 'secrets.state.expired',
  revoked: 'secrets.state.revoked',
}

/** Цвета бейджа по смыслу: ждёт ввода — caution, истёк — warning, отозван — destructive. */
export const STATE_BADGE_CLASSES: Record<VaultSecretState, string> = {
  pending: 'bg-status-caution/15 text-status-caution',
  active: 'bg-status-success/15 text-status-success',
  expired: 'bg-status-warning/15 text-status-warning',
  revoked: 'bg-destructive/10 text-destructive',
}

/** Подсказка-объяснение для состояний, в которых секрет использовать нельзя. */
export const STATE_HINT_KEYS: Partial<Record<VaultSecretState, string>> = {
  pending: 'secrets.hint.notInitialized',
  revoked: 'secrets.hint.revoked',
}

/**
 * Действия карточки для состояния записи.
 *
 * Предлагается **только** то, что сервер примет: у `pending` нет значения,
 * поэтому ротация/отзыв бессмысленны (нужно «вписать значение»); `revoked`
 * требует `restore`, а не повторного отзыва. Истёкшую запись лечит новый срок
 * (`expires_at` через PATCH) либо замена значения.
 */
export interface SecretStateActions {
  /** Вписать значение в `pending`-запись (`POST /:id/rotate`). */
  fillValue: boolean
  /** Заменить значение (`POST /:id/rotate`). */
  rotate: boolean
  /** Правка метаданных (`PATCH /:id`). */
  edit: boolean
  /** Отзыв (`POST /:id/revoke`). */
  revoke: boolean
  /** Возврат в строй (`POST /:id/restore`). */
  restore: boolean
  /** Продлить срок (`PATCH /:id` с `expires_at`). */
  extend: boolean
}

/** Набор действий по состоянию (неизвестное состояние считаем `active`). */
export function secretStateActions(state: VaultSecretState): SecretStateActions {
  switch (state) {
    case 'pending':
      return {
        fillValue: true,
        rotate: false,
        edit: false,
        revoke: false,
        restore: false,
        extend: false,
      }
    case 'revoked':
      return {
        fillValue: false,
        rotate: false,
        edit: false,
        revoke: false,
        restore: true,
        extend: false,
      }
    case 'expired':
      return {
        fillValue: false,
        rotate: true,
        edit: false,
        revoke: false,
        restore: false,
        extend: true,
      }
    case 'active':
    default:
      return {
        fillValue: false,
        rotate: true,
        edit: true,
        revoke: true,
        restore: false,
        extend: false,
      }
  }
}

/**
 * Состояние из ответа сервера: неизвестное/отсутствующее значение не ломает
 * карточку и инвентарь — считаем запись активной (как было до ADR-151).
 */
export function resolveSecretState(value: unknown): VaultSecretState {
  return VAULT_SECRET_STATES.includes(value as VaultSecretState)
    ? (value as VaultSecretState)
    : 'active'
}
