/**
 * Триггер композера, когда модель задана **агентом** (`agent_model` в DTO).
 *
 * Пара `AgentDefinition.provider`/`model` авторитетна: движок перекрывает ею
 * настройки сессии, роутер и балансир. Поэтому кнопка **отключена** (дропдаун
 * не открывается — иначе человек выбрал бы пару, которую движок проигнорирует),
 * а причина живёт в подсказке: «Модель задана в параметрах агента» + имя агента
 * + предупреждение, если пара не разрешается, + сведения о модели (провайдер,
 * имя, техническое имя, окно контекста — как у обычного триггера).
 *
 * Вынесено из `ModelSelector` отдельным компонентом: у файла свой потолок
 * размера (`scripts/size-budget.json`, ADR-095), а ветка отключённого триггера
 * нужна в двух местах (обычный и компактный вид).
 */
import type { Ref } from 'react'
import { ProviderIcon } from '@/components/admin/ProviderIcon'
import type { ProviderInfo } from '@/lib/api/providers'
import type { AgentModelView } from '@/lib/agentModel'

export interface AgentModelTriggerProps {
  view: AgentModelView
  /** Компактный вид (узкие места: панель сессии, мобильная шапка). */
  compact?: boolean
  /** Провайдер пары агента — его иконка в триггере (как у обычной модели). */
  provider?: ProviderInfo | null
  /**
   * Показывать подпись модели. Правило то же, что у обычного триггера
   * (`!isMobile || alwaysShowLabel`): на телефоне остаётся только иконка.
   */
  showLabel?: boolean
  triggerRef?: Ref<HTMLButtonElement>
}

export function AgentModelTrigger({
  view,
  compact = false,
  provider = null,
  showLabel = true,
  triggerRef,
}: AgentModelTriggerProps) {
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
      {/* Иконка — провайдера пары: так же выглядит обычный триггер (у него тоже
          `ProviderIcon`). Провайдер пары может быть не в каталоге — тогда
          `ProviderIcon` сам даёт фолбек. */}
      <ProviderIcon
        icon={provider?.icon ?? ''}
        iconUrl={provider?.icon_url}
        enabled={provider?.enabled !== false}
        baseUrl={provider?.url}
        size={14}
        className="text-muted-foreground shrink-0"
      />
      {showLabel && (
        <span
          className={
            compact
              ? 'font-medium text-foreground text-xs truncate'
              : 'min-w-0 font-medium text-xs text-foreground whitespace-nowrap max-w-[12.5rem] truncate'
          }
        >
          {view.label}
        </span>
      )}
    </button>
  )
}
