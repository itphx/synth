/**
 * Триггер композера, когда модель задана **агентом** (`agent_model` в DTO).
 *
 * Пара `AgentDefinition.provider`/`model` авторитетна: движок перекрывает ею
 * настройки сессии, роутер и балансир. Поэтому кнопка **отключена** (дропдаун
 * не открывается — иначе человек выбрал бы пару, которую движок проигнорирует),
 * а причина живёт в подсказке: «Модель задана в параметрах агента» + имя агента
 * + предупреждение, если пара не разрешается.
 *
 * Вынесено из `ModelSelector` отдельным компонентом: у файла свой потолок
 * размера (`scripts/size-budget.json`, ADR-095), а ветка отключённого триггера
 * нужна в двух местах (обычный и компактный вид).
 */
import type { Ref } from 'react'
import { Icon } from '../icon/Icon'
import type { AgentModelView } from '@/lib/agentModel'

export interface AgentModelTriggerProps {
  view: AgentModelView
  /** Компактный вид (узкие места: панель сессии, мобильная шапка). */
  compact?: boolean
  triggerRef?: Ref<HTMLButtonElement>
}

export function AgentModelTrigger({ view, compact = false, triggerRef }: AgentModelTriggerProps) {
  return (
    <button
      ref={triggerRef}
      type="button"
      disabled
      aria-disabled
      data-testid="model-selector-agent-fixed"
      className="model-selector-trigger flex shrink-0 items-center gap-1.5 min-w-0 cursor-not-allowed opacity-70"
      aria-label={view.label}
      title={view.text || undefined}
      data-title-tip-lines={JSON.stringify(view.lines)}
    >
      {/* Модель агента — не выбор человека: иконка фиксации (щит), а не логотип
          провайдера (провайдер пары может быть не разрешён в каталоге). */}
      <Icon name="shield-keyhole" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span
        className={
          compact
            ? 'font-medium text-foreground text-xs truncate'
            : 'min-w-0 font-medium text-xs text-foreground whitespace-nowrap max-w-[12.5rem] truncate'
        }
      >
        {view.label}
      </span>
    </button>
  )
}
