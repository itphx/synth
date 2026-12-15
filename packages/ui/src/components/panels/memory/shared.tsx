import React from 'react'
import { cn } from '@/lib/utils'

/** Статус HTTP-ошибки (503 — порты памяти не подключены). */
export function statusOf(err: unknown): number | undefined {
  return typeof (err as { status?: unknown })?.status === 'number'
    ? (err as { status: number }).status
    : undefined
}

/** Машиночитаемый код ошибки сервера (ADR-075). */
export function codeOf(err: unknown): string | undefined {
  const code = (err as { code?: unknown })?.code
  return typeof code === 'string' ? code : undefined
}

/** Текст ошибки для inline-вывода. */
export function errorMessageOf(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

/** Строка «подпись — значение» (как `StatCell` в «Статистике»). */
export function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-muted-foreground">{label}</span>
      <span className={cn('ml-auto truncate text-right tabular-nums text-foreground', mono && 'font-mono')}>
        {value}
      </span>
    </div>
  )
}
