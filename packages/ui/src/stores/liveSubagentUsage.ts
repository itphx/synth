import { costCurrencyKey } from '@/lib/currency'
import type { LiveSubagentCallUsage, LiveSubagentSessionUsage } from './chatStore'

/**
 * ADR-070 §2.6: агрегат live-вклада саб-агентов по вызовам (единая точка для
 * `updateLiveSubagentUsage` и `dropLiveSubagentCall`).
 */
export function aggregateLiveSubagentUsage(
  byCall: Record<string, LiveSubagentCallUsage>,
): LiveSubagentSessionUsage {
  let input = 0
  let output = 0
  let total = 0
  let cacheRead = 0
  let cacheWrite = 0
  let reasoning = 0
  let cost = 0
  let anyCost = false
  let anyEstimated = false
  // C2b: не смешиваем валюты — копим раздельно по кодам, номинальная сумма
  // (`costUsd`) остаётся для обратной совместимости.
  const costByCurrency: Record<string, number> = {}
  for (const call of Object.values(byCall)) {
    input += call.usage.input_tokens || 0
    output += call.usage.output_tokens || 0
    total += call.usage.total_tokens || 0
    cacheRead += call.usage.cache_read_tokens || 0
    cacheWrite += call.usage.cache_write_tokens || 0
    reasoning += call.usage.reasoning_tokens || 0
    if (call.costUsd !== undefined) {
      cost += call.costUsd
      anyCost = true
      const key = costCurrencyKey(call.costCurrency)
      costByCurrency[key] = (costByCurrency[key] ?? 0) + call.costUsd
    }
    if (call.estimated) anyEstimated = true
  }
  const currencies = Object.keys(costByCurrency)
  const costCurrency = currencies.length === 1 ? currencies[0] : undefined
  return {
    usage: {
      input_tokens: input,
      output_tokens: output,
      total_tokens: total,
      cache_read_tokens: cacheRead,
      cache_write_tokens: cacheWrite,
      reasoning_tokens: reasoning,
    },
    ...(anyCost ? { costUsd: cost } : {}),
    ...(costCurrency !== undefined ? { costCurrency } : {}),
    ...(currencies.length > 0 ? { costByCurrency } : {}),
    estimated: anyEstimated,
    byCall,
  }
}
