# Контракт плана/ToDo/журнала (PROP-054)

- `types/project.ts`: `MARKDOWN_LIMITS` — лимиты Markdown-полей в **байтах**
  (`invariants` 64 КиБ, `journalEntry` 16 КиБ, `planDescription` 16 КиБ,
  `todoContent` 4 КиБ); `ProjectLogEntry.updatedAt?`/`updatedBy?` — аддитивные
  поля правки записи журнала (PROP-054). Экспорт — из subpath
  `@itphx/synth-shared/types` (браузер-безопасно, без `node:*`).
- `schemas/index.ts`: `planDependencySchema`/`planColumnSchema`/`planItemSchema`/
  `projectPlanSchema`/`todoItemSchema`/`projectLogEntrySchema` — **passthrough**
  (при чтении/импорте неизвестные поля сохраняются); тела мутаций —
  **strict**: `planItemCreateSchema`/`planItemUpdateSchema`/`planItemMoveSchema`/
  `planColumnCreateSchema`/`planColumnUpdateSchema`/`planColumnDeleteSchema`/
  `planColumnsOrderSchema`/`todoCreateSchema`/`todoUpdateSchema`/`todoOrderSchema`/
  `todoClearSchema`/`projectLogCreateSchema`/`projectLogUpdateSchema`/
  `projectInvariantsUpdateSchema`. Экспорт — из subpath
  `@itphx/synth-shared/schemas` (корневой импорт тянет `config/loader` →
  `node:fs` — в UI брать только subpath).
