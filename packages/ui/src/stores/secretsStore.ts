import { create } from 'zustand'
// Подпуть `types`, а не корневой баррель: корень реэкспортирует `schemas`
// (zod), и value-импорт из него тянул бы схемы в чанк сторов.
import type { VaultSecretMeta, VaultSecretScopeRef } from '@itphx/synth-shared'
import {
  synthApi,
  type RotateMasterKeyResult,
  type SecretCreateInput,
  type SecretPatchInput,
  type VaultSecretRef,
  type VaultSecretsStatus,
} from '@/lib/api/synthApi'
import { secretErrorCode } from '@/lib/api/secrets'
import { i18nText } from '@/lib/i18n/text'

/**
 * PROP-145: состояние раздела «Секреты» (вкладки модалки).
 *
 * Секреты адресуются **скоупом** (инстанс либо проект) — ключ списка и есть
 * ключ скоупа (`instance` / `projectId`). Значения секретов в сторе нет и быть
 * не может: наружу приходят только метаданные (`mask`, вид, срок) — «значение
 * вводится только при создании и при ротации» (write-only, PROP-145).
 */

/** Ключ скоупа инстанса в `items`/`loading`/`error`. */
export const SECRETS_INSTANCE_KEY = 'instance'

/** Ключ скоупа для карт стора: `instance` либо `projectId`. */
export function secretsScopeKey(ref: VaultSecretScopeRef): string {
  return ref.scope === 'instance' ? SECRETS_INSTANCE_KEY : (ref.projectId ?? '')
}

/**
 * Код отказа контура секретов → i18n-ключ понятного текста.
 *
 * Тексты сервера локализованы, но нестабильны; UI показывает свою формулировку
 * по **машинному** коду (docs/API_V2.md §5.46): `PROJECT_REQUIRED`,
 * `SCOPE_MISMATCH`, `SECRET_IN_USE`, `ROTATION_UNSUPPORTED`, `CONFLICT`
 * (занятое имя), а также коды порта (`encryption_unavailable`,
 * `decrypt_failed`, `hash_not_revealable`).
 */
const SECRET_ERROR_KEYS: Record<string, string> = {
  PROJECT_REQUIRED: 'secrets.error.projectRequired',
  SCOPE_MISMATCH: 'secrets.error.scopeMismatch',
  SECRET_IN_USE: 'secrets.error.inUse',
  // ADR-151: «значения ещё нет» и «запись отозвана» — оба запрещают
  // использование; текст говорит, чем это лечится (`rotate` / `restore`).
  SECRET_NOT_INITIALIZED: 'secrets.error.notInitialized',
  SECRET_REVOKED: 'secrets.error.revoked',
  ROTATION_UNSUPPORTED: 'secrets.error.rotationUnsupported',
  CONFLICT: 'secrets.error.conflict',
  FORBIDDEN: 'secrets.error.forbidden',
  NOT_FOUND: 'secrets.error.notFound',
  VALIDATION_ERROR: 'secrets.error.validation',
  encryption_unavailable: 'secrets.error.encryptionUnavailable',
  decrypt_failed: 'secrets.error.decryptFailed',
  hash_not_revealable: 'secrets.error.hashNotRevealable',
}

/**
 * Текст ошибки операции с секретом.
 *
 * Экспортируется для компонентов, которые получают ошибку не из стора, а из
 * своей формы: правило «код → понятный текст» одно на всех.
 */
export function secretsErrorMessage(err: unknown, fallbackKey = 'secrets.error.generic'): string {
  const code = secretErrorCode(err)
  const key = code ? SECRET_ERROR_KEYS[code] : undefined
  if (key) return i18nText(key)
  const message = err instanceof Error ? err.message : ''
  return message || i18nText(fallbackKey)
}

/** Список метаданных секретов скоупа — по ключу скоупа. */
type SecretsByScope = Record<string, VaultSecretMeta[]>

/** Страничные метаданные списка секретов (по ключу скоупа). */
export interface SecretsPageMeta {
  /** Всего записей в скоупе (серверный `total`). */
  total: number
  /** Смещение следующей страницы (`null` — страниц больше нет). */
  nextOffset: number | null
  /** Идёт ли догрузка следующей страницы. */
  loadingMore: boolean
}

interface SecretsStore {
  /** Списки по скоупам: `instance` либо `projectId` (значений в них нет). */
  items: SecretsByScope
  /** Страничные метаданные списков — по ключу скоупа (`total`/`nextOffset`). */
  pageMeta: Record<string, SecretsPageMeta>
  /** Ссылки потребителей по id секрета (`GET /secrets/:id/refs`). */
  refs: Record<string, VaultSecretRef[]>
  /** Идёт ли чтение списка скоупа. */
  loading: Record<string, boolean>
  /** Ошибка чтения списка скоупа (мутации показывают ошибку сами). */
  error: Record<string, string | null>

  /** Сводка вкладки «Управление» (`GET /secrets/status`). */
  status: VaultSecretsStatus | null
  statusLoading: boolean
  statusError: string | null

  /**
   * Счётчик успешных мутаций (инвалидация): по нему перечитывают свои данные
   * потребители секретов (вкладка «Управление», карточки со ссылками).
   */
  revision: number

  /**
   * Слой секретов изменился на сервере (событие шины `secrets.updated` —
   * другой клиент/пользователь или тул `synth_secret_*`): поднять `revision`,
   * чтобы открытые списки и сводка перечитались без перезагрузки страницы.
   */
  applyEvent: () => void

  fetchSecrets: (ref: VaultSecretScopeRef) => Promise<void>
  /**
   * Догрузить следующую страницу списка скоупа (`offset = nextOffset`).
   *
   * Записи дописываются в `items[key]` (с дедупликацией по id), метаданные
   * страницы обновляются. Промис резолвится **после** обновления стора —
   * этого ждёт цикл догрузки `usePanelPagination`.
   */
  loadMoreSecrets: (ref: VaultSecretScopeRef) => Promise<void>
  fetchStatus: () => Promise<void>
  /** Ссылки секрета; результат кладётся в `refs[id]` и возвращается. */
  fetchRefs: (ref: VaultSecretScopeRef, id: string) => Promise<VaultSecretRef[]>
  createSecret: (input: SecretCreateInput) => Promise<VaultSecretMeta>
  patchSecret: (
    ref: VaultSecretScopeRef,
    id: string,
    patch: SecretPatchInput,
  ) => Promise<VaultSecretMeta>
  rotateSecret: (
    ref: VaultSecretScopeRef,
    id: string,
    value: string,
    /** Новый refresh-токен OAuth (PROP-145) — отдельным полем тела. */
    refreshValue?: string,
  ) => Promise<VaultSecretMeta>
  deleteSecret: (ref: VaultSecretScopeRef, id: string) => Promise<void>
  /**
   * Отзыв записи (ADR-151): материал остаётся, использование прекращается до
   * восстановления. Возвращённые метаданные (`state: 'revoked'`) кладутся в
   * список — карточка сразу показывает кнопки своего состояния.
   */
  revokeSecret: (ref: VaultSecretScopeRef, id: string) => Promise<VaultSecretMeta>
  /** Возврат отозванной записи в строй; состояние пересчитывает сервер. */
  restoreSecret: (ref: VaultSecretScopeRef, id: string) => Promise<VaultSecretMeta>
  rotateMasterKey: () => Promise<RotateMasterKeyResult>
  /** Сброс состояния (модалка закрыта — следующий вход читает данные заново). */
  reset: () => void
}

/** Порядок в списке: по имени (сервер тоже отдаёт по имени). */
function sortByName(items: VaultSecretMeta[]): VaultSecretMeta[] {
  return [...items].sort((a, b) => a.name.localeCompare(b.name))
}

export const useSecretsStore = create<SecretsStore>((set, get) => ({
  items: {},
  pageMeta: {},
  refs: {},
  loading: {},
  error: {},

  status: null,
  statusLoading: false,
  statusError: null,

  revision: 0,

  fetchSecrets: async (ref) => {
    const key = secretsScopeKey(ref)
    set((s) => ({ loading: { ...s.loading, [key]: true }, error: { ...s.error, [key]: null } }))
    try {
      const page = await synthApi.listSecrets(ref)
      set((s) => ({
        items: { ...s.items, [key]: sortByName(page.secrets) },
        pageMeta: {
          ...(s.pageMeta ?? {}),
          [key]: {
            total: page.total ?? page.secrets.length,
            nextOffset: page.next_offset ?? null,
            loadingMore: false,
          },
        },
        loading: { ...s.loading, [key]: false },
      }))
    } catch (err) {
      set((s) => ({
        // Список не затирается: ошибка перечитывания не должна «обнулять» уже
        // показанные метаданные (у значений тут ничего не теряется).
        error: { ...s.error, [key]: secretsErrorMessage(err, 'secrets.error.load') },
        loading: { ...s.loading, [key]: false },
      }))
    }
  },

  loadMoreSecrets: async (ref) => {
    const key = secretsScopeKey(ref)
    const meta = get().pageMeta?.[key]
    const offset = meta?.nextOffset
    // Страниц больше нет (или список ещё не читали) — догружать нечего.
    if (offset === null || offset === undefined) return
    set((s) => ({
      pageMeta: {
        ...(s.pageMeta ?? {}),
        [key]: { total: meta.total, nextOffset: offset, loadingMore: true },
      },
      error: { ...s.error, [key]: null },
    }))
    try {
      const page = await synthApi.listSecrets(ref, { offset })
      set((s) => {
        const existing = s.items[key] ?? []
        const seen = new Set(existing.map((item) => item.id))
        const added = page.secrets.filter((item) => !seen.has(item.id))
        return {
          items: { ...s.items, [key]: sortByName([...existing, ...added]) },
          pageMeta: {
            ...(s.pageMeta ?? {}),
            [key]: {
              total: page.total ?? existing.length + added.length,
              nextOffset: page.next_offset ?? null,
              loadingMore: false,
            },
          },
        }
      })
    } catch (err) {
      set((s) => ({
        error: { ...s.error, [key]: secretsErrorMessage(err, 'secrets.error.load') },
        pageMeta: {
          ...(s.pageMeta ?? {}),
          [key]: { total: meta.total, nextOffset: meta.nextOffset, loadingMore: false },
        },
      }))
    }
  },

  fetchStatus: async () => {
    set({ statusLoading: true, statusError: null })
    try {
      const status = await synthApi.getSecretsStatus()
      set({ status, statusLoading: false })
    } catch (err) {
      set({
        statusError: secretsErrorMessage(err, 'secrets.error.loadStatus'),
        statusLoading: false,
      })
    }
  },

  fetchRefs: async (ref, id) => {
    try {
      const refs = await synthApi.getSecretRefs(ref, id)
      set((s) => ({ refs: { ...s.refs, [id]: refs } }))
      return refs
    } catch {
      // Ссылки — вспомогательные данные: отказ чтения не блокирует карточку
      // (удаление всё равно проверит сервер и ответит `SECRET_IN_USE`).
      set((s) => ({ refs: { ...s.refs, [id]: [] } }))
      return []
    }
  },

  createSecret: async (input) => {
    const meta = await synthApi.createSecret(input)
    const key = input.scope === 'instance' ? SECRETS_INSTANCE_KEY : (input.project_id ?? '')
    set((s) => ({
      items: { ...s.items, [key]: sortByName([...(s.items[key] ?? []), meta]) },
      revision: s.revision + 1,
    }))
    return meta
  },

  patchSecret: async (ref, id, patch) => {
    const meta = await synthApi.patchSecret(ref, id, patch)
    const key = secretsScopeKey(ref)
    set((s) => ({
      items: {
        ...s.items,
        [key]: sortByName((s.items[key] ?? []).map((item) => (item.id === id ? meta : item))),
      },
      revision: s.revision + 1,
    }))
    return meta
  },

  rotateSecret: async (ref, id, value, refreshValue) => {
    // Лишний `undefined` в вызове API не передаём: тело без `refresh_value`
    // означает «токен не трогать» (PROP-145).
    const meta = await synthApi.rotateSecret(
      ref,
      id,
      value,
      ...(refreshValue !== undefined ? [refreshValue] : []),
    )
    const key = secretsScopeKey(ref)
    set((s) => ({
      items: {
        ...s.items,
        [key]: (s.items[key] ?? []).map((item) => (item.id === id ? meta : item)),
      },
      revision: s.revision + 1,
    }))
    return meta
  },

  deleteSecret: async (ref, id) => {
    await synthApi.deleteSecret(ref, id)
    const key = secretsScopeKey(ref)
    set((s) => {
      const { [id]: _removedRefs, ...restRefs } = s.refs
      void _removedRefs
      return {
        items: { ...s.items, [key]: (s.items[key] ?? []).filter((item) => item.id !== id) },
        refs: restRefs,
        revision: s.revision + 1,
      }
    })
  },

  revokeSecret: async (ref, id) => {
    const meta = await synthApi.revokeSecret(ref, id)
    const key = secretsScopeKey(ref)
    set((s) => ({
      items: {
        ...s.items,
        [key]: (s.items[key] ?? []).map((item) => (item.id === id ? meta : item)),
      },
      revision: s.revision + 1,
    }))
    return meta
  },

  restoreSecret: async (ref, id) => {
    const meta = await synthApi.restoreSecret(ref, id)
    const key = secretsScopeKey(ref)
    set((s) => ({
      items: {
        ...s.items,
        [key]: (s.items[key] ?? []).map((item) => (item.id === id ? meta : item)),
      },
      revision: s.revision + 1,
    }))
    return meta
  },

  rotateMasterKey: async () => {
    const result = await synthApi.rotateMasterKey()
    set((s) => ({ revision: s.revision + 1 }))
    // После ротации меняется и сводка (источник/состояние ключа) — перечитываем.
    void get().fetchStatus()
    return result
  },

  applyEvent: () => {
    set((s) => ({ revision: s.revision + 1 }))
  },

  reset: () =>
    set({ items: {}, pageMeta: {}, refs: {}, loading: {}, error: {}, status: null, statusError: null }),
}))
