import { useRef, useEffect, useCallback, useState } from 'react'
import type { GitFileStatusKind } from '@itphx/synth-shared/types'
import { Icon } from '@/components/icon/Icon'
import { ContextMenu } from '@/components/ui/contextMenu'
import { usePointContextMenu } from '@/hooks/usePointContextMenu'
import { useI18n } from '@/lib/i18n'
import { hasVcsDot } from '@/lib/gitStatus'
import { cn } from '@/lib/utils'
import type { TreeNodeBase, TreeAction, TreeStatus } from './types'
import type { SessionLabelTone } from '@/lib/sessionBadgeState'

const iconSizeMap = { sm: 'h-3.5 w-3.5', md: 'h-4 w-4' } as const

/**
 * Классы точки-индикатора по статусу узла.
 *
 * Семантика — только токены темы (`status-*`/`destructive`), палитра Tailwind
 * в дереве не используется. `status-caution` — единственный токен, который
 * стабильно оранжевый и в светлой, и в тёмной схеме (`status-warning` несёт
 * иную семантику — «очередь зависла», и в ряде тем он не оранжевый).
 *
 * Анимация (`animate-notification-blink`) — только у *живых* состояний:
 * `busy-live` (ход реально идёт) и `approval` (нужен человек). Легаси `busy`
 * («сервер говорит busy, но живого подтверждения нет») — статичная: мигание по
 * залипшему серверному `activity` не имеет конца (репорт владельца). Модель
 * бейджа (`sessionBadgeState`) это значение больше **не отдаёт** — у состояния
 * без живого подтверждения точки нет вовсе; легаси оставлено для внешних
 * вызовов дерева. `attention` («работа стоит, нужен „Продолжить“») — тоже
 * статичная.
 */
const statusClassName: Record<TreeStatus, string> = {
  'busy-live': 'bg-status-info animate-notification-blink',
  busy: 'bg-status-info',
  attention: 'bg-status-caution',
  // Legacy-алиасы: модель бейджа их больше не отдаёт, но внешние вызовы дерева
  // могли передавать прежние имена — поведение не ломаем.
  streaming: 'bg-status-info animate-notification-blink',
  blocked: 'bg-destructive',
  stalled: 'bg-status-warning animate-notification-blink',
  pending: 'bg-muted-foreground',
  approval: 'bg-status-caution animate-notification-blink',
}

/**
 * Текстовый дубль статуса: цвет точки сам по себе недоступен для скринридера,
 * поэтому у точки есть подпись (`aria-label` + тултип). Ключи из `leftPanel.*`
 * — уже в обоих словарях, новых не заводим.
 */
const statusLabelKey: Record<TreeStatus, string> = {
  'busy-live': 'leftPanel.streaming',
  // «Сервер сообщает о работе» — легаси-значение: модель бейджа его больше не
  // отдаёт (точки без живого подтверждения нет), но внешние вызовы дерева
  // могли передавать прежнее имя — подпись и поведение не ломаем.
  busy: 'leftPanel.streaming',
  attention: 'leftPanel.attentionNeeded',
  streaming: 'leftPanel.streaming',
  blocked: 'leftPanel.blocked',
  stalled: 'leftPanel.attentionNeeded',
  pending: 'leftPanel.answerReady',
  // Статус `approval` — ждёт подтверждения прав: свой ключ, чтобы не путать
  // его с «работа стоит» (`attention`/`stalled` → `attentionNeeded`).
  approval: 'leftPanel.approvalNeeded',
}

/**
 * Классы цвета названия по тону модели `sessionBadgeState` (ADR-118 §1).
 *
 * Только токены темы: палитра Tailwind (`orange-400` и пр.) в статусах дерева
 * не используется. `neutral` — пустая строка: тон не перебивает VCS-цвет,
 * мутность и обычный текст.
 *
 * `warning` — «активность прекратилась, исход не просмотрен»: токен
 * `--status-attention` — жёлтый **текстовый** токен (4,6:1 на песочной панели
 * светлой темы и 11:1 в тёмной). `--status-notice` для текста не годится:
 * на панели светлой темы контраст 2,2:1. Не путать с `caution` — тот оранжевый
 * (`--status-caution`) и значит «требуется действие человека».
 */
const labelToneClassName: Record<SessionLabelTone, string> = {
  neutral: '',
  caution: 'text-status-caution',
  warning: 'text-status-attention',
  error: 'text-status-error',
  success: 'text-status-success',
}

/**
 * ADR-076 (этап 1): точка и цвет названия по виду изменения файла.
 *
 * Точка рисуется **справа от имени** и только у tracked-видов (`hasVcsDot`):
 * `untracked`/`ignored` показываются цветом названия. Цвет — не единственный
 * сигнал: у точки есть `aria-label`/`title` с i18n-подписью (`file.vcs.*`).
 * Цвета — только токены темы.
 */
const vcsDotClassName: Record<GitFileStatusKind, string> = {
  added: 'bg-status-success',
  renamed: 'bg-status-success',
  modified: 'bg-status-caution',
  typechange: 'bg-status-caution',
  deleted: 'bg-status-error',
  conflict: 'bg-destructive',
  untracked: 'bg-muted-foreground/70',
  ignored: 'bg-muted-foreground/50',
}

const vcsTextClassName: Record<GitFileStatusKind, string> = {
  added: 'text-status-success',
  renamed: 'text-status-success',
  modified: 'text-status-caution',
  typechange: 'text-status-caution',
  deleted: 'text-status-error line-through',
  conflict: 'text-destructive',
  untracked: 'text-status-success',
  ignored: 'text-muted-foreground/50',
}

function ActionButton({ action, alwaysVisible }: { action: TreeAction; alwaysVisible: boolean }) {
  // Меню рендерится в портале: когда курсор уходит со строки в попап, строка
  // теряет :hover. Держим открытое меню в состоянии, чтобы триггер не пропадал
  // (иначе Radix Popper теряет якорь и попап «убегает» вверх/в угол).
  const [menuOpen, setMenuOpen] = useState(false)

  const variantClass = action.variant === 'destructive'
    ? 'hover:bg-status-error/10 hover:text-status-error'
    : action.variant === 'primary'
      ? 'bg-primary/10 text-primary hover:bg-primary/20'
      : 'bg-interactive text-muted-foreground hover:bg-interactive-hover hover:text-foreground'

  const visibilityClass = alwaysVisible
    ? ''
    : menuOpen
      ? 'inline-flex'
      : 'hidden group-hover:inline-flex'
  // Базовый `inline-flex` обязателен: без него у всегда-видимой кнопки
  // (`alwaysVisible`, класс видимости пустой) оставался бы дефолтный
  // `display: inline-block`, и `items-center`/`justify-center` не работали бы —
  // иконка не центрировалась (дефект был виден в секции «Избранное»).
  // `hidden` в `visibilityClass` идёт позже и всё равно перекрывает базовый
  // `inline-flex`; `group-hover:inline-flex` возвращает видимость по наведению.
  const buttonClass = cn(
    'inline-flex h-4 w-4 items-center justify-center rounded transition-colors',
    visibilityClass,
    variantClass,
  )
  // Дополнительный класс действия (цвет звезды/булавки) принадлежит иконке:
  // кнопка уже несёт свои `text-*` из `variantClass`, и цвет действия в них бы
  // проиграл по специфичности порядка утилит.
  const iconClass = cn('h-3.5 w-3.5', action.className)

  // Действие с пунктами меню (гибрид: «создать локально / на сервере») — кнопка
  // становится триггером контекстного меню, а не мгновенным действием.
  if (action.menuItems && action.menuItems.length > 0) {
    return (
      <ContextMenu
        open={menuOpen}
        onOpenChange={setMenuOpen}
        trigger={
          <button
            onClick={(e) => e.stopPropagation()}
            className={buttonClass}
            title={action.title}
          >
            <Icon name={action.icon} className={iconClass} />
          </button>
        }
        items={action.menuItems}
        align="end"
      />
    )
  }

  return (
    <button
      onClick={(e) => { e.stopPropagation(); action.onClick?.() }}
      className={buttonClass}
      title={action.title}
    >
      <Icon name={action.icon} className={iconClass} />
    </button>
  )
}

export function TreeNode({
  id,
  label,
  labelMuted,
  depth = 0,

  icon,
  iconColor,
  iconSize = 'sm',

  isExpanded,
  hasChildren,
  onToggle,

  subtitle,
  count,
  suffix,
  badge,

  title,

  isActive,
  isTabOpen,
  isSelected,
  selectionMode,

  isRenaming,
  renameValue,
  onRenameChange,
  onRenameCommit,
  onRenameCancel,

  draggable,
  onDragStart,
  onDrop,
  onDragOver,

  status,
  vcsStatus,

  labelTone,
  labelAriaKey,

  actions,
  contextItems,

  onClick,
  onDoubleClick,

  className,
  rowClassName,
}: TreeNodeBase) {
  const { t } = useI18n()
  const renameRef = useRef<HTMLInputElement>(null)
  const rowRef = useRef<HTMLDivElement>(null)
  // Подпись статуса — текстовый дубль цвета точки (доступность).
  const statusLabel = status ? t(statusLabelKey[status]) : ''
  const vcsLabel = vcsStatus ? t(`file.vcs.${vcsStatus}`) : ''
  // Тон названия: поле из модели `sessionBadgeState`. Для обратной совместимости
  // (вызовы без модели) `approval` по-прежнему красит название — прежнее
  // поведение не ломается. Остальные статусы название не красят.
  const labelToneResolved: SessionLabelTone = labelTone ?? (status === 'approval' ? 'caution' : 'neutral')
  // Тон без точки (`error`/`success`) не имеет визуального дубля цвета — его
  // подпись вешается на текст названия (`title`). Если точка есть, подпись уже
  // несёт она (`aria-label` + `title`) — дублировать не нужно.
  const labelToneLabel =
    !status && labelToneResolved !== 'neutral' && labelAriaKey ? t(labelAriaKey) : ''

  useEffect(() => {
    if (isRenaming) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          renameRef.current?.focus()
          renameRef.current?.select()
        })
      })
    }
  }, [isRenaming])

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter') onRenameCommit?.()
    if (e.key === 'Escape') onRenameCancel?.()
  }, [onRenameCommit, onRenameCancel])

  const handleRowClick = () => {
    if (isRenaming) return
    onClick?.()
  }

  // Группа — строка с раскрытием (`hasChildren !== undefined`, см. стрелку ниже).
  const isGroup = hasChildren !== undefined

  /**
   * PROP-167 (шаг 0, п 6): клавиатура строки дерева.
   *
   * Строка — `role="treeitem"`, фокусируемая (`tabIndex={0}`): Enter/Space делают
   * то же, что клик по строке (открыть сессию/проект/файл); `Space` гасим, иначе
   * список прокручивается. Для группы стрелки вправо/влево раскрывают/сворачивают
   * (`onToggle`). События вложенных элементов (кнопки действий, «⋮», поле
   * переименования) не перехватываем — у них своя семантика
   * (`e.target !== e.currentTarget`).
   */
  const handleRowKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      if (!isRenaming) onClick?.()
      return
    }
    if (!isGroup || !onToggle) return
    if (e.key === 'ArrowRight' && !isExpanded) {
      e.preventDefault()
      onToggle()
      return
    }
    if (e.key === 'ArrowLeft' && isExpanded) {
      e.preventDefault()
      onToggle()
    }
  }, [isGroup, isExpanded, isRenaming, onClick, onToggle])

  const resolvedIconSize = iconSizeMap[iconSize]
  const iconClass = cn(resolvedIconSize, 'shrink-0')
  const arrowClass = cn(resolvedIconSize, 'text-muted-foreground')

  const actionButtons = actions?.filter((a) => !a.alwaysVisible) ?? []
  const alwaysVisibleButtons = actions?.filter((a) => a.alwaysVisible) ?? []
  // Строго булево: `contextItems` необязателен (заголовки секций «Избранное»/«Архив»,
  // группа «Без проекта»), и `undefined` не должен утекать в `enabled` хука —
  // иначе там сработает дефолт `enabled = true` и ПКМ откроет пустую рамку меню.
  const hasContextMenu = (contextItems?.length ?? 0) > 0
  const hasSubtitle = !!subtitle
  const [menuOpen, setMenuOpen] = useState(false)
  // Правая группа строки: действия, триггер «⋮» и статусная точка. Раньше точка
  // жила отдельным элементом на уровне строки (`ml-auto`), а при наличии
  // подписи (второй строки) строка рендерится с `items-start` — точка уезжала
  // к верху и не совпадала по вертикали с кнопками (репорт владельца).
  // Один кластер с `items-center` выравнивает их по центру относительно друг
  // друга, а строка по-прежнему остаётся `items-start` при наличии подписи.
  const showActionCluster = !selectionMode && !isRenaming && (actionButtons.length > 0 || alwaysVisibleButtons.length > 0)
  const showContextMenu = !selectionMode && !isRenaming && hasContextMenu
  // ПКМ / долгий тап / Shift+F10 открывают меню строки в точке (портал `CursorMenu`).
  // Кнопка «⋮» остаётся fallback'ом (Radix-попап с якорем).
  const { menu: pointMenu, triggerProps } = usePointContextMenu({
    items: contextItems ?? [],
    enabled: showContextMenu,
    testId: 'tree-node-menu',
    ariaLabel: t('common.moreActions'),
  })
  const showStatusDot = !!status && !isRenaming
  const showRightCluster = showActionCluster || showContextMenu || showStatusDot

  return (
    <div
      ref={rowRef}
      role="treeitem"
      aria-level={depth + 1}
      aria-expanded={isGroup ? !!isExpanded : undefined}
      tabIndex={0}
      className={cn(
        'group flex gap-1.5 rounded px-2 py-1 text-sm cursor-pointer transition-colors hover:bg-interactive-hover',
        hasSubtitle ? 'items-start' : 'items-center',
        isSelected && 'bg-primary/15',
        isActive && !isSelected && 'bg-primary/10',
        className,
        rowClassName,
      )}
      title={title}
      draggable={draggable && !selectionMode}
      onDragStart={(e) => { if (!selectionMode) onDragStart?.(e) }}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onClick={handleRowClick}
      onContextMenu={triggerProps.onContextMenu}
      // Долгий тап не стартует по вложенной кнопке (действия/«⋮») — у неё своя
      // семантика; ПКМ и клавиатура строки при этом работают как обычно.
      onPointerDown={(e) => {
        if ((e.target as Element | null)?.closest('button')) return
        triggerProps.onPointerDown(e)
      }}
      onPointerMove={triggerProps.onPointerMove}
      onPointerUp={triggerProps.onPointerUp}
      onPointerCancel={triggerProps.onPointerCancel}
      onClickCapture={triggerProps.onClickCapture}
      onDoubleClick={(e) => {
        if (isRenaming || selectionMode) return
        // Двойной клик по вложенной кнопке (действие/меню) строку не трогает.
        if ((e.target as HTMLElement | null)?.closest('button')) return
        onDoubleClick?.()
      }}
      onKeyDown={(e) => {
        triggerProps.onKeyDown(e)
        if (e.defaultPrevented) return
        handleRowKeyDown(e)
      }}
      data-tree-node={id}
    >
      {selectionMode && (
        <Icon
          name={isSelected ? 'checkbox' : 'checkbox-blank'}
          className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
        />
      )}

      {hasChildren !== undefined && (
        <span
          className={cn('flex items-center justify-center shrink-0', arrowClass)}
          onClick={(e) => { e.stopPropagation(); onToggle?.() }}
        >
          <Icon name={isExpanded ? 'arrow-down-s' : 'arrow-right-s'} className={resolvedIconSize} />
        </span>
      )}
      {hasChildren === undefined && (
        <span className={cn('flex items-center justify-center shrink-0', arrowClass, 'invisible')}>
          <Icon name="arrow-right-s" className={resolvedIconSize} />
        </span>
      )}

      {icon && (
        <Icon
          name={icon}
          className={cn(
            iconClass,
            hasSubtitle && 'mt-0.5',
            (isActive || isTabOpen) ? 'text-primary' : 'text-muted-foreground',
          )}
          style={iconColor ? { color: iconColor } : undefined}
        />
      )}

      <div className="flex flex-col min-w-0 flex-1">
        {isRenaming ? (
          <div className="flex items-center gap-0.5">
            <input
              ref={renameRef}
              type="text"
              value={renameValue}
              onChange={(e) => onRenameChange?.(e.target.value)}
              onKeyDown={handleKeyDown}
              onClick={(e) => e.stopPropagation()}
              className="flex-1 min-w-0 rounded bg-interactive px-1 py-0 text-sm text-foreground outline-none"
            />
            <button
              onClick={(e) => { e.stopPropagation(); onRenameCommit?.() }}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-status-success"
              title={t('leftPanel.confirm')}
            >
              <Icon name="check" className="h-3.5 w-3.5" />
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); onRenameCancel?.() }}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-destructive"
              title={t('leftPanel.cancel')}
            >
              <Icon name="close" className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : (
          <>
            <div className="flex items-center gap-1 min-w-0">
              <span
                className={cn(
                  'truncate text-sm leading-tight',
                  // Тон модели `sessionBadgeState` приоритетнее VCS и мутности:
                  // ошибка/завершение/требуется действие важнее вида файла.
                  labelToneResolved !== 'neutral'
                    ? labelToneClassName[labelToneResolved]
                    : vcsStatus ? vcsTextClassName[vcsStatus]
                    : labelMuted ? 'text-muted-foreground'
                    : 'text-foreground',
                )}
                // Полное имя — в подписи; у тона без точки к нему добавлен смысл
                // цвета, иначе он был бы доступен только зрением.
                title={labelToneLabel ? `${label} — ${labelToneLabel}` : label}
              >
                {label}
              </span>
              {/* Точка — сразу после имени; у untracked/ignored её нет (цвет
                  названия — единственный сигнал). */}
              {vcsStatus && hasVcsDot(vcsStatus) && (
                <span
                  className={cn('h-1.5 w-1.5 shrink-0 rounded-full', vcsDotClassName[vcsStatus])}
                  role="img"
                  aria-label={vcsLabel}
                  title={vcsLabel}
                  data-vcs-dot={vcsStatus}
                />
              )}
              {badge}
            </div>
            {subtitle && (
              <span className="text-[0.65rem] text-muted-foreground leading-none truncate">
                {subtitle}
              </span>
            )}
          </>
        )}
      </div>

      {!isRenaming && suffix && (
        <span className="text-xs text-muted-foreground shrink-0 group-hover:hidden">{suffix}</span>
      )}

      {!isRenaming && count !== undefined && (
        <span className="text-xs text-muted-foreground shrink-0 group-hover:hidden">{count}</span>
      )}

      {/*
        Правая полоса: действия, триггер «⋮» и статусная точка. `min-h-4` —
        фиксированная высота полосы (16px, как у кнопки «⋮»). Без неё скрытые
        до наведения кнопки (`hidden group-hover:*`) выпадают из потока, кластер
        сжимается до высоты точки (8px), и точка «прыгает» вверх на 4px при
        появлении кнопки: без наведения она выше, с наведением — на месте.
        С `min-h-4` центр точки всегда один и тот же.
      */}
      {showRightCluster && (
        <div className="ml-auto flex min-h-4 shrink-0 items-center gap-1">
          {showActionCluster && (
            <>
              {alwaysVisibleButtons.map((action) => (
                <ActionButton key={action.id} action={action} alwaysVisible />
              ))}
              {actionButtons.map((action) => (
                <ActionButton key={action.id} action={action} alwaysVisible={false} />
              ))}
            </>
          )}

          {showContextMenu && (
            // Кнопка «⋮» остаётся фокусируемой (не `display:none` в покое): в покое
            // сжата до нуля, но раскрывается по hover строки и по фокусу с клавиатуры
            // (`focus-within`), сохраняя прежний вид hover на десктопе. `-mr-1` в покое
            // компенсирует один из двух `gap-1` кластера вокруг сжатого flex-элемента
            // (иначе между соседями было бы 8px вместо 4px), возвращаясь к `mr-0` при
            // раскрытии. `data-tree-more` — стабильный якорь
            // для touch-правил в `styles/index.css` (на coarse-pointer/device-phone/tablet
            // кнопка видна, т.к. hover там нет).
            <div
              data-tree-more=""
              className={cn(
                'shrink-0',
                menuOpen
                  ? 'w-4'
                  : 'w-0 -mr-1 overflow-hidden group-hover:mr-0 group-hover:w-4 focus-within:mr-0 focus-within:w-4',
              )}
            >
              <ContextMenu
                open={menuOpen}
                onOpenChange={setMenuOpen}
                trigger={
                  <button
                    type="button"
                    onClick={(e) => e.stopPropagation()}
                    title={t('common.moreActions')}
                    aria-label={t('common.moreActions')}
                    className="flex h-4 w-4 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                  >
                    <Icon name="more-2" className="h-3.5 w-3.5" />
                  </button>
                }
                items={contextItems ?? []}
                align="end"
              />
            </div>
          )}

          {status && !isRenaming && (
            <span
              className={cn('h-2 w-2 shrink-0 rounded-full', statusClassName[status])}
              role="img"
              aria-label={statusLabel}
              title={statusLabel}
            />
          )}
        </div>
      )}
      {pointMenu}
    </div>
  )
}
