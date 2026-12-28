import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { VaultSecretMeta } from '@itphx/synth-shared/types'
import { useI18n } from '@/lib/i18n'
import { STATE_BADGE_CLASSES, STATE_LABEL_KEYS, resolveSecretState } from '@/lib/vault/secretState'
import { isImeEvent } from '@/lib/shortcuts'
import { cn } from '@/lib/utils'
import { SECRETS_INSTANCE_KEY, useSecretsStore } from '@/stores/secretsStore'
import { Icon } from '../icon/Icon'
import { Divider } from '../ui/Divider'

export interface SecretAutocompleteProps {
  /** Текст после ведущего `&` (без него): имя секрета либо `имя:ключ`. */
  query: string
  position: { left: number }
  /**
   * Выбор строки. Ключ `kv`-секрета — второй аргумент (`null` — весь секрет):
   * композер вставляет `&имя` либо `&имя:ключ`, а адрес токена собирает core.
   */
  onSelect: (name: string, key: string | null) => void
  onClose: () => void
  /** Число строк, отвечающих на Enter — родителю, чтобы не отправлять сообщение при открытом списке. */
  onMatchesChange?: (count: number) => void
  /** Проект сессии: вместе с инстансными показываются его секреты. */
  projectId?: string | null
}

/**
 * Подъём поповера над якорем: 9px до рамки композера (border 1px + py-2 8px)
 * + 8px зазора. Позиционируем в CSS, а не по замеру высоты textarea: высота
 * внутри обработчика input измеряется недостоверно (DOM ещё не устоял).
 */
const POPUP_LIFT = 'calc(100% + 17px)'

/** Строка списка: сама запись либо ключ `kv`-секрета («весь секрет» — `key: null`). */
interface SecretRow {
  type: 'secret' | 'key'
  meta: VaultSecretMeta
  key: string | null
  /** Строка реагирует на Enter/клик (иначе — только показывает состояние). */
  interactive: boolean
  testId: string
}

/**
 * Имена ключей `kv`-записи из метаданных (`kindSpec.keys`) — **без значений**.
 * Список выводит сервер из материала, поэтому имена всегда совпадают с тем,
 * что реально лежит в записи.
 */
function kvKeys(meta: VaultSecretMeta): string[] {
  return meta.kind === 'kv' ? (meta.kindSpec?.keys ?? []) : []
}

/**
 * ADR-126 §6, ADR-153 §2: `&`-пикер секретов над композером.
 *
 * Источник — **только метаданные** реестра секретов (`useSecretsStore`):
 * инстансные записи плюс записи проекта сессии. Значения в пикере не
 * читаются и не показываются — наружу отдаётся лишь маска (ADR-151); у `kv`
 * видны **имена** ключей (`kindSpec.keys`), которых достаточно для ссылки.
 *
 * Строка: имя (моно) и описание второй строкой; для `kv` — подменю «весь
 * секрет» + имена ключей. `pending`/`revoked`/`expired` показываются, но не
 * выбираются: сервер такой ссылки всё равно не разрешит (`SECRET_UNRESOLVED`).
 *
 * Клавиатура, позиционирование и `data-testid` — как у соседних пикеров
 * (`$`/`#`/`!`).
 */
export function SecretAutocomplete({
  query,
  position,
  onSelect,
  onClose,
  onMatchesChange,
  projectId,
}: SecretAutocompleteProps) {
  const { t } = useI18n()

  const ref = useRef<HTMLDivElement>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const [highlightedIdx, setHighlightedIdx] = useState(0)
  /** Раскрытая запись `kv` (подменю ключей); одновременно — только одна. */
  const [expandedName, setExpandedName] = useState<string | null>(null)

  const instanceItems = useSecretsStore((s) => s.items[SECRETS_INSTANCE_KEY])
  const projectItems = useSecretsStore((s) => (projectId ? s.items[projectId] : undefined))
  const fetchSecrets = useSecretsStore((s) => s.fetchSecrets)
  // Реестр перечитывается на открытии и после любой мутации (`revision`):
  // гейт «грузить только если список пуст» держал бы старый состав до
  // перезагрузки страницы (как у `#`-пикера сниппетов). Своего канала событий
  // у секретов нет — новый не изобретаем.
  const revision = useSecretsStore((s) => s.revision)

  useEffect(() => {
    void fetchSecrets({ scope: 'instance', projectId: null })
    if (projectId) void fetchSecrets({ scope: 'project', projectId })
  }, [projectId, revision, fetchSecrets])

  // Список ещё не прочитан — показываем «загрузку», а не «ничего не найдено»:
  // иначе на первом `&` пикер успевал бы мигнуть пустым состоянием.
  const loading = instanceItems === undefined || (projectId ? projectItems === undefined : false)

  const entries = useMemo<VaultSecretMeta[]>(() => {
    const all = [...(instanceItems ?? []), ...(projectItems ?? [])]
    return [...all].sort((a, b) => a.name.localeCompare(b.name))
  }, [instanceItems, projectItems])

  /**
   * Запрос разбирается на имя и (для `kv`) ключ: `&corp-env:API` — имя
   * `corp-env`, ключ `API`. Ввод `имя:` сразу раскрывает подменю ключей — иначе
   * ключ нельзя было бы выбрать с клавиатуры.
   */
  const parsedQuery = useMemo(() => {
    const raw = query.trim().toLowerCase()
    const colon = raw.indexOf(':')
    return colon === -1
      ? { name: raw, key: null as string | null }
      : { name: raw.slice(0, colon), key: raw.slice(colon + 1) }
  }, [query])

  /**
   * Фильтр по имени и описанию (регистронезависимо) — то же правило, что у
   * поиска по списку секретов (`SecretsList.matchesSecretQuery`): секрет ищут
   * по смыслу, а не только по точному имени. Хвост `:ключ` на имя не влияет.
   */
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return entries
    return entries.filter(
      (entry) =>
        entry.name.toLowerCase().includes(parsedQuery.name) ||
        (entry.description ?? '').toLowerCase().includes(needle),
    )
  }, [entries, query, parsedQuery.name])

  /**
   * Ключи `kv` для показа: при вводе `&имя:пр` — только подходящие по префиксу
   * (если не подошёл ни один, показываем весь список: лучше лишнее, чем пустота).
   */
  const kvKeysOf = useCallback(
    (meta: VaultSecretMeta): string[] => {
      const all = kvKeys(meta)
      const needle = parsedQuery.key
      if (all.length === 0 || !needle) return all
      const matched = all.filter((key) => key.toLowerCase().startsWith(needle.toLowerCase()))
      return matched.length > 0 ? matched : all
    },
    [parsedQuery.key],
  )

  /** Раскрытая `kv`-запись: выбранная руками либо заданная запросом `имя:`/`имя:ключ`. */
  const effectiveExpanded = parsedQuery.key === null ? expandedName : parsedQuery.name

  /** Видимые строки: записи плюс раскрытые ключи `kv`-записи. */
  const rows = useMemo<SecretRow[]>(() => {
    const out: SecretRow[] = []
    for (const meta of filtered) {
      const state = resolveSecretState(meta.state)
      const active = state === 'active'
      const expanded = kvKeys(meta).length > 0 && effectiveExpanded === meta.name
      // Раскрытая по запросу `имя:` запись — заголовок группы, а не выбор:
      // Enter должен взять ключ (или «весь секрет»), а не запись целиком.
      const header = expanded && parsedQuery.key !== null
      out.push({
        type: 'secret',
        meta,
        key: null,
        // `kv` без раскрытия реагирует на выбор: раскрывает подменю.
        interactive: active && !header,
        testId: `secret-row-${meta.name}`,
      })
      if (!expanded) continue
      out.push({
        type: 'key',
        meta,
        key: null,
        interactive: active,
        testId: `secret-row-${meta.name}-whole`,
      })
      for (const key of kvKeysOf(meta)) {
        out.push({
          type: 'key',
          meta,
          key,
          interactive: active,
          testId: `secret-row-${meta.name}-key-${key}`,
        })
      }
    }
    return out
  }, [filtered, effectiveExpanded, parsedQuery.key, kvKeysOf])

  const matches = useMemo(() => rows.filter((row) => row.interactive).length, [rows])

  /**
   * Индексы выбираемых строк: подсветка никогда не стоит на неактивной строке
   * (иначе первый Enter ничего бы не делал) и не уходит за край.
   */
  const selectableIdx = useMemo(
    () => rows.reduce<number[]>((acc, row, idx) => (row.interactive ? [...acc, idx] : acc), []),
    [rows],
  )

  /**
   * Первая выбираемая строка — с неё начинается подсветка после смены запроса.
   * Через ref: эффект сброса не должен перезапускаться на каждое раскрытие
   * `kv` (иначе стрелки «сбрасывали» бы выбор на первую строку).
   */
  const firstSelectableRef = useRef(0)
  firstSelectableRef.current = selectableIdx[0] ?? 0

  useEffect(() => {
    setHighlightedIdx(firstSelectableRef.current)
  }, [query, entries.length])

  useEffect(() => {
    onMatchesChange?.(matches)
  }, [matches, onMatchesChange])

  useEffect(() => {
    itemRefs.current[highlightedIdx]?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
  }, [highlightedIdx])

  /** Выбор строки: запись целиком, «весь секрет» или конкретный ключ `kv`. */
  const choose = useCallback(
    (row: SecretRow) => {
      if (!row.interactive) return
      // `kv` с ключами: первый Enter/клик раскрывает подменю, выбор — в нём.
      if (
        row.type === 'secret'
        && kvKeys(row.meta).length > 0
        && effectiveExpanded !== row.meta.name
      ) {
        setExpandedName(row.meta.name)
        return
      }
      onSelect(row.meta.name, row.type === 'key' ? row.key : null)
    },
    [effectiveExpanded, onSelect],
  )

  const navigate = useCallback(
    (delta: number) => {
      if (selectableIdx.length === 0) return
      const pos = selectableIdx.indexOf(highlightedIdx)
      const next =
        pos === -1
          ? selectableIdx[0]!
          : selectableIdx[(pos + delta + selectableIdx.length) % selectableIdx.length]!
      setHighlightedIdx(next)
    },
    [selectableIdx, highlightedIdx],
  )

  // Закрытие по клику/тапу вне списка (pointerdown покрывает мышь и тач).
  useEffect(() => {
    const handler = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node | null
      if (!target || !ref.current) return
      if (!ref.current.contains(target)) onClose()
    }
    document.addEventListener('pointerdown', handler, true)
    return () => document.removeEventListener('pointerdown', handler, true)
  }, [onClose])

  // Клавиатура: Enter/Tab — выбор (у `kv` — раскрытие подменю), стрелки —
  // навигация и раскрытие/сворачивание ключей, Escape — закрытие. Родитель не
  // отправляет сообщение, пока список непуст.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // IME-композиция: Enter/Escape принадлежат IME — пункт не выбираем и не закрываем.
      if (isImeEvent(e)) return
      const current = rows[highlightedIdx]
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault()
          navigate(1)
          break
        case 'ArrowUp':
          e.preventDefault()
          navigate(-1)
          break
        case 'ArrowRight': {
          const keys = current ? kvKeysOf(current.meta) : []
          if (current?.type === 'secret' && keys.length > 0) {
            e.preventDefault()
            setExpandedName(current.meta.name)
          }
          break
        }
        case 'ArrowLeft':
          if (expandedName) {
            e.preventDefault()
            setExpandedName(null)
          }
          break
        case 'Enter':
        case 'Tab':
          if (current) {
            e.preventDefault()
            choose(current)
          }
          break
        case 'Escape':
          e.preventDefault()
          onClose()
          break
      }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [navigate, rows, highlightedIdx, choose, kvKeysOf, expandedName, onClose])

  const isEmpty = rows.length === 0

  return (
    <div
      ref={ref}
      data-testid="secret-autocomplete"
      className="absolute z-50 flex flex-col overflow-hidden rounded-xl bg-popover text-popover-foreground ring-1 ring-foreground/10 shadow-lg max-h-[min(24rem,60vh)]"
      style={{ bottom: POPUP_LIFT, left: position.left, width: '28rem', maxWidth: '100%' }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="px-3 py-1.5 text-[0.625rem] uppercase tracking-wide text-popover-foreground/60">
        {t('chat.secretAutocomplete.title')}
      </div>
      <Divider inset tone="raised" />

      {loading ? (
        <div className="px-3 py-2 text-xs text-popover-foreground/70">{t('common.loading')}</div>
      ) : isEmpty ? (
        <div
          className="px-3 py-2 text-xs text-popover-foreground/70"
          data-testid="secret-autocomplete-empty"
        >
          {t('chat.secretAutocomplete.empty')}
        </div>
      ) : (
        <div className="flex-1 min-h-0 overflow-y-auto p-1" role="list">
          {rows.map((row, idx) => {
            const state = resolveSecretState(row.meta.state)
            const keys = kvKeysOf(row.meta)
            const expandable = row.type === 'secret' && keys.length > 0
            const expanded = expandable && effectiveExpanded === row.meta.name
            const label =
              row.type === 'key' && row.key !== null
                ? `&${row.meta.name}:${row.key}`
                : `&${row.meta.name}`
            return (
              <button
                key={`${row.meta.scope}:${row.meta.projectId ?? ''}:${row.testId}`}
                ref={(el) => {
                  itemRefs.current[idx] = el
                }}
                type="button"
                role="listitem"
                data-testid={row.testId}
                data-secret-state={state}
                aria-disabled={row.interactive ? undefined : true}
                onMouseEnter={() => setHighlightedIdx(idx)}
                onClick={() => choose(row)}
                className={cn(
                  'flex w-full min-h-10 items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  idx === highlightedIdx
                    ? 'bg-interactive-selection text-interactive-selection-foreground'
                    : 'hover:bg-interactive-hover',
                  !row.interactive && 'opacity-60 cursor-default',
                  row.type === 'key' && 'pl-7',
                )}
              >
                <Icon
                  name={row.type === 'key' ? 'key' : 'shield-keyhole'}
                  className="mt-0.5 size-3.5 shrink-0 text-popover-foreground/70"
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 flex-wrap min-w-0">
                    <span className="font-mono text-xs font-medium break-words">{label}</span>
                    {row.type === 'key' && row.key === null && (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[0.625rem] font-medium text-muted-foreground">
                        {t('chat.secretAutocomplete.whole')}
                      </span>
                    )}
                    {row.type === 'secret' && (
                      <>
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[0.625rem] font-medium text-muted-foreground">
                          {t(`secrets.kind.${row.meta.kind}`)}
                        </span>
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[0.625rem] font-medium text-muted-foreground">
                          {t(
                            `chat.secretAutocomplete.scope.${
                              row.meta.scope === 'project' ? 'project' : 'instance'
                            }`,
                          )}
                        </span>
                      </>
                    )}
                    <span
                      data-testid={`${row.testId}-state`}
                      className={cn(
                        'rounded px-1.5 py-0.5 text-[0.625rem] font-medium',
                        STATE_BADGE_CLASSES[state],
                      )}
                    >
                      {t(STATE_LABEL_KEYS[state])}
                    </span>
                    {expandable && row.type === 'secret' && (
                      <span className="text-[0.625rem] text-popover-foreground/60">
                        {expanded
                          ? t('chat.secretAutocomplete.collapseKeys')
                          : t('chat.secretAutocomplete.expandKeys')}
                      </span>
                    )}
                  </span>
                  {row.type === 'secret' && row.meta.description && (
                    <span className="mt-0.5 block whitespace-normal break-words text-[0.6875rem] text-popover-foreground/70">
                      {row.meta.description}
                    </span>
                  )}
                </span>
              </button>
            )
          })}
        </div>
      )}

      <Divider inset tone="raised" />
      <div className="px-3 py-1 text-[0.625rem] text-popover-foreground/60">
        {t('chat.secretAutocomplete.keyboardHint')}
      </div>
    </div>
  )
}
