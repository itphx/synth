/**
 * Перепись кита правой панели: единые секции/сетка/контролы.
 *
 * Правая панель переведена на плоские секции (`PanelSection`/`PanelSectionHeader`),
 * единую сетку (`PanelTab` p-3/space-y-4, внутри секций 8px) и кит контролов
 * `PanelControls` (`PanelInput`/`PanelSelect`/`PanelField`/`PanelChip`/
 * `PanelIconButton`/`PanelToggleRow`; высота — `--panel-control-height`,
 * 30px на десктопе и 40px на touch). Сырые `<select>`/`<input>`/`<textarea>`,
 * локальные копии `FIELD_CLASS`/`export const BADGE`, `Button size="icon"` и
 * `pointer-coarse:size-10` в правой панели возвращают рассинхрон высоты и
 * разнобой вёрстки; удалённые `ExpandableListRow`/`RowBadge` в списках панели
 * заменены на `PanelCard`/`PANEL_BADGE`, поэтому ловятся этой переписью.
 *
 * Осознанные исключения — только через `RAW_CONTROL_ALLOWLIST` с причиной.
 * Новый файл правой панели без записи в списке не проверяется, поэтому список
 * ниже — единая точка входа для вкладок; расширяй её вместе с новой вкладкой.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Корень пакета ui: тест лежит в `src/components/panels`. */
const UI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

/** Файлы правой панели (вкладки, их секции и общие киты карточек/форм). */
const PANEL_FILES = [
  'src/components/panels/SecretsTab.tsx',
  'src/components/panels/SessionSecretsSection.tsx',
  'src/components/panels/MemoryTab.tsx',
  'src/components/panels/memory/MemoryFactsSection.tsx',
  'src/components/panels/memory/MemoryIndexesSection.tsx',
  'src/components/panels/memory/MemoryProviderStats.tsx',
  'src/components/panels/memory/MemoryAutomationSection.tsx',
  'src/components/panels/memory/MemoryProviderStatusSection.tsx',
  'src/components/panels/memory/MemoryFactEditForm.tsx',
  'src/components/panels/memory/shared.tsx',
  'src/components/panels/automation/AutomationTab.tsx',
  'src/components/panels/automation/AutomationHistory.tsx',
  'src/components/panels/automation/AutomationCard.tsx',
  'src/components/panels/ProcessesTab.tsx',
  'src/components/panels/TerminalsSection.tsx',
  'src/components/panels/BlockingRunCard.tsx',
  'src/components/panels/ReferencesTab.tsx',
  'src/components/panels/ContextTab.tsx',
  'src/components/panels/StatsTab.tsx',
  'src/components/panels/SessionSettingsTab.tsx',
  'src/components/panels/ProjectTab.tsx',
  'src/components/panels/ProjectInstructions.tsx',
  'src/components/panels/work/TodoSummary.tsx',
  'src/components/snippets/SnippetScopeEditor.tsx',
  'src/components/vault/SecretForm.tsx',
  'src/components/vault/SecretsList.tsx',
  'src/components/vault/SecretValueFields.tsx',
  'src/components/vault/SecretCard.tsx',
] as const

/**
 * Осознанные исключения для сырых контролов: файл → причина.
 * Всё остальное (включая `type="range"`/`checkbox`/`radio`) — через кит или
 * через эту карту с объяснением, почему контрол не панельный.
 */
const RAW_CONTROL_ALLOWLIST: Readonly<Record<string, string>> = {
  'src/components/panels/ProjectTab.tsx':
    'чекбоксы allowlist профилей исполнения/браузера (type="checkbox") — список флагов, не поле панели',
  'src/components/panels/work/TodoSummary.tsx':
    'форма добавления/правки пункта ToDo (textarea + select статуса) — общий work-компонент с модальным окном, нативные контролы сохраняют поведение',
}

/** Снять комментарии, сохранив номера строк. */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (chunk) => chunk.replace(/[^\n]/g, ''))
    .replace(/^[ \t]*\/\/.*$/gm, '')
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length
}

interface CensusViolation {
  file: string
  line: number
  rule: string
  snippet: string
}

const RAW_CONTROL = /<(?:select|input|textarea)\b/g
const FIELD_CLASS_DUP = /\bFIELD_CLASS\b/g
const EXPORTED_BADGE = /\bexport\s+const\s+BADGE\b/g
const ICON_SIZE_BUTTON = /\bsize=["']icon["']/g
const POINTER_COARSE_TEN = /pointer-coarse:size-10/g
/** Вертикальные зазоры блоков (`mt-2`, `mb-3`, …): их задаёт сетка панели. */
const BLOCK_MARGIN = /\b(?:mt|mb)-(?:[2-9]|\d{2,})\b/g
/** Удалённый примитив строки списка: карточки списков — только `PanelCard`/`PANEL_BADGE`. */
const LEGACY_LIST_ROW = /\b(?:ExpandableListRow|RowBadge)\b/g

function checkFile(file: string, rawText: string): CensusViolation[] {
  const text = stripComments(rawText)
  const violations: CensusViolation[] = []

  const collect = (regex: RegExp, rule: string, allow = false): void => {
    if (allow) return
    regex.lastIndex = 0
    for (const match of text.matchAll(regex)) {
      const index = match.index ?? 0
      violations.push({
        file,
        line: lineOf(text, index),
        rule,
        snippet: (text.split('\n')[lineOf(text, index) - 1] ?? '').trim().slice(0, 120),
      })
    }
  }

  collect(RAW_CONTROL, 'сырой контрол вместо кита PanelControls/PanelField', file in RAW_CONTROL_ALLOWLIST)
  collect(FIELD_CLASS_DUP, 'локальный FIELD_CLASS вместо PanelInput/PanelSelect')
  collect(EXPORTED_BADGE, 'export const BADGE — дубль PANEL_BADGE из PanelCard')
  collect(ICON_SIZE_BUTTON, 'Button size="icon" — в правой панели только PanelIconButton')
  collect(POINTER_COARSE_TEN, 'pointer-coarse:size-10 — высоту задаёт --panel-control-height')
  collect(BLOCK_MARGIN, 'ad-hoc вертикальный mt-*/mb-* — зазор задаёт сетка (PanelTab/PanelSection)')
  collect(LEGACY_LIST_ROW, 'ExpandableListRow/RowBadge удалены — используйте PanelCard/PANEL_BADGE')

  return violations
}

describe('Перепись кита правой панели', () => {
  it('список файлов правой панели читается и не пуст', () => {
    expect(PANEL_FILES.length).toBeGreaterThan(10)
    for (const file of PANEL_FILES) {
      expect(() => readFileSync(join(UI_ROOT, file), 'utf8'), file).not.toThrow()
    }
  })

  it('в файлах правой панели нет сырых контролов/дублей кита/size="icon"/mt-зазоров/старых строк', () => {
    const violations: CensusViolation[] = []
    for (const file of PANEL_FILES) {
      const text = readFileSync(join(UI_ROOT, file), 'utf8')
      violations.push(...checkFile(file, text))
    }

    const report = violations
      .map((v) => `${v.file}:${v.line} — ${v.rule}\n    ${v.snippet}`)
      .join('\n')

    expect(violations, `Нарушения кита правой панели:\n${report}`).toEqual([])
  })

  it('allowlist сырых контролов содержит только существующие файлы и причины', () => {
    for (const [file, reason] of Object.entries(RAW_CONTROL_ALLOWLIST)) {
      expect(PANEL_FILES, `allowlist: ${file}`).toContain(file)
      expect(reason.trim().length, `причина allowlist для ${file}`).toBeGreaterThan(10)
    }
  })
})
