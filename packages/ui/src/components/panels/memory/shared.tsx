import React from 'react'
import { cn } from '@/lib/utils'

/** Общий стиль бейджа (как в админ-разделе «Память»). */
export const BADGE = 'shrink-0 rounded px-1.5 py-0.5 text-[0.625rem] font-medium'

/** Цвет бейджа готовности памяти. */
export const READINESS_CLASS: Record<string, string> = {
  ready: 'bg-status-success/15 text-status-success',
  degraded: 'bg-status-warning/15 text-status-warning',
  unavailable: 'bg-destructive/15 text-destructive',
}

/** Инпут/селект компактной формы правой панели. */
export const FIELD_CLASS =
  'w-full rounded-md bg-input border border-border px-2 py-1.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring'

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

/** Карточка-секция правой панели (как `Section` в «Статистике»). */
export function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-border bg-card p-3">
      <h4 className="mb-2 text-xs font-medium text-muted-foreground uppercase tracking-wide">
        {title}
      </h4>
      <div className="space-y-2">{children}</div>
    </div>
  )
}
