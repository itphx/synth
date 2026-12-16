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
 * Пагинация списков — часть кита: список карточек из массива листается китовым
 * футером (`PanelListFooter` + `usePanelPagination`, порция 20 строк, «ещё N» /
 * «все TOTAL» / «Свернуть»), а не своими кнопками «Показать ещё». Файлы списков
 * (`LIST_FILES`) проверяются эвристикой: `.map(` + JSX-карточка списка
 * (`PanelCard`/`AutomationCard`/`RunCard`/`SecretCard`/`TerminalCard`) без
 * импорта `PanelListFooter` — нарушение, кроме осознанных исключений
 * `PAGINATION_ALLOWLIST` (полные списки без серверных страниц, превью,
 * фиксированные наборы) с причиной.
 *
 * Осознанные исключения — только через `RAW_CONTROL_ALLOWLIST` (контролы) и
 * `PAGINATION_ALLOWLIST` (списки) с причиной.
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
  'src/components/panels/stats/StatsBits.tsx',
  'src/components/panels/stats/LastAnswerSection.tsx',
  'src/components/panels/stats/SessionStatsSection.tsx',
  'src/components/panels/stats/PromptCompositionSection.tsx',
  'src/components/panels/stats/BuiltinToolsSection.tsx',
  'src/components/panels/stats/McpServersSection.tsx',
  'src/components/panels/stats/SkillsSection.tsx',
  'src/components/panels/stats/CommandsSection.tsx',
  'src/components/panels/stats/HistorySection.tsx',
  'src/components/panels/stats/AgentsStatsSection.tsx',
  'src/components/panels/SessionSettingsTab.tsx',
  'src/components/panels/session/SessionSettingsBlock.tsx',
  'src/components/panels/session/SettingGroup.tsx',
  'src/components/panels/session/SessionExecutorProfileField.tsx',
  'src/components/panels/session/SessionBrowserProfileField.tsx',
  'src/components/panels/session/SessionAllowSection.tsx',
  'src/components/panels/session/SessionMcpSection.tsx',
  'src/components/panels/session/SessionSkillsSection.tsx',
  'src/components/panels/session/SessionTodosSection.tsx',
  'src/components/panels/session/WorktreeSelector.tsx',
  'src/components/panels/ProjectTab.tsx',
  'src/components/panels/project/WorktreesBlock.tsx',
  'src/components/panels/project/ProjectExecutorBlock.tsx',
  'src/components/panels/project/ProjectMcpBlock.tsx',
  'src/components/panels/project/ProjectSkillsBlock.tsx',
  'src/components/panels/project/ProjectAccessBlock.tsx',
  'src/components/panels/project/ProjectOwnershipBlock.tsx',
  'src/components/panels/project/InvariantsSection.tsx',
  'src/components/panels/project/ProjectJournalPreview.tsx',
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
  'src/components/panels/project/ProjectExecutorBlock.tsx':
    'чекбоксы allowlist профилей исполнения/браузера (type="checkbox") — список флагов, не поле панели',
}

/**
 * Файлы со списками правой панели: те же файлы панели плюс выделенные компоненты
 * списков (полный журнал в модальном окне, превью плана, прогоны пайплайна).
 * `TodoSummary` уже в `PANEL_FILES`; левая панель (`components/panels/left-panel/*`)
 * сюда не входит — у её дерева своя пагинация (`load-more-*`).
 */
const LIST_FILES = [
  ...PANEL_FILES,
  'src/components/panels/work/JournalList.tsx',
  'src/components/panels/work/PlanSummary.tsx',
  'src/components/pipelines/PipelineTab.tsx',
] as const

/**
 * Осознанные исключения для пагинации: файл → причина, почему его список не
 * листается китовым футером (полный список без серверных страниц, превью,
 * фиксированный набор). Файл, который уже импортирует `PanelListFooter`, в
 * allowlist не попадает — устаревшую/лишнюю запись роняет обратная проверка.
 */
const PAGINATION_ALLOWLIST: Readonly<Record<string, string>> = {
  'src/components/panels/memory/MemoryIndexesSection.tsx':
    'индексы памяти проекта/инстанса — единицы записей, порт отдаёт полный список без страниц',
  'src/components/panels/automation/AutomationCard.tsx':
    'не список: карточка автоматизации, `.map` собирает её действия для PanelCard',
  'src/components/panels/session/SessionAllowSection.tsx':
    'сессионные allow-правила — полный набор сессии, постраничного API нет',
  'src/components/panels/session/SessionMcpSection.tsx':
    'MCP-скоуп сессии — полный набор эффективных серверов, постраничного API нет',
  'src/components/panels/session/SessionSkillsSection.tsx':
    'скоуп скиллов сессии — полный набор эффективных скиллов, постраничного API нет',
  'src/components/panels/session/WorktreeSelector.tsx':
    'рабочий каталог сессии — инвентарь worktree проекта (полный список из стора), постраничного API нет',
  'src/components/panels/project/WorktreesBlock.tsx':
    'инвентарь worktree проекта — полный список из стора, постраничного API нет',
  'src/components/panels/project/ProjectMcpBlock.tsx':
    'проектный MCP-скоуп — полный набор известных серверов проекта, постраничного API нет',
  'src/components/panels/project/ProjectSkillsBlock.tsx':
    'проектный скоуп скиллов — полный набор, постраничного API нет',
  'src/components/panels/project/ProjectAccessBlock.tsx':
    'карточки блока «Доступ» — участники и группы выбранной проекции (полный набор формы), серверных страниц нет',
  'src/components/panels/project/InvariantsSection.tsx':
    'инварианты проекта — полный инвентарь (по одной карточке на элемент), постраничного API нет',
  'src/components/panels/project/ProjectJournalPreview.tsx':
    'превью журнала (5 записей → полный журнал в WorkModal)',
  'src/components/panels/ReferencesTab.tsx':
    'ссылки на сессии — сервер отдаёт весь набор (`GET /sessions/:id/references`), постраничного API нет',
  'src/components/panels/ProjectInstructions.tsx':
    'фиксированный набор файлов инструкций (AGENTS.md и подключённые URL)',
  'src/components/panels/work/TodoSummary.tsx':
    'ToDo — полный список сессии (группы по статусам), серверных страниц нет',
  'src/components/snippets/SnippetScopeEditor.tsx':
    'сниппеты скоупа — небольшой полный набор (общий компонент настроек и панели)',
  'src/components/vault/SecretsList.tsx':
    'порцию режет вызывающая вкладка (`visibleLimit`) — футер пагинации у SecretsTab',
  'src/components/vault/SecretCard.tsx':
    'не список: карточка секрета, `.map` — строки её тела и потребителей',
  'src/components/panels/work/PlanSummary.tsx':
    'превью плана: первые пункты группы + «показать ещё» → полный PlanBoard в модальном окне',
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

/**
 * Список карточек из массива: есть `.map(` (комментарии сняты) и JSX-карточка
 * списка. Импорт `@/components/ui/PanelCard` и упоминания в JSDoc не считаются —
 * поэтому карточка ищется именно как JSX-элемент.
 */
const LIST_MAP = /\.map\(/
const LIST_CARD_JSX = /<\s*(?:PanelCard|AutomationCard|RunCard|SecretCard|TerminalCard)\b/
/** Импорт китового футера пагинации (список пагинирован). */
const PAGINATION_FOOTER = /\bPanelListFooter\b/

/** Похож ли файл на список карточек, рисуемый из массива. */
function rendersCardList(text: string): boolean {
  return LIST_MAP.test(text) && LIST_CARD_JSX.test(text)
}

/** Список карточек без китового футера пагинации (кроме осознанных исключений). */
function checkPagination(file: string, rawText: string): CensusViolation[] {
  const text = stripComments(rawText)
  if (!rendersCardList(text)) return []
  if (PAGINATION_FOOTER.test(text)) return []
  if (file in PAGINATION_ALLOWLIST) return []
  const index = text.search(LIST_MAP)
  const line = lineOf(text, index)
  return [
    {
      file,
      line,
      rule: 'список карточек из массива без китовой пагинации (PanelListFooter + usePanelPagination)',
      snippet: (text.split('\n')[line - 1] ?? '').trim().slice(0, 120),
    },
  ]
}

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

  it('списки карточек правой панели пагинируются китовым PanelListFooter', () => {
    const violations: CensusViolation[] = []
    for (const file of LIST_FILES) {
      const text = readFileSync(join(UI_ROOT, file), 'utf8')
      violations.push(...checkPagination(file, text))
    }

    const report = violations
      .map((v) => `${v.file}:${v.line} — ${v.rule}\n    ${v.snippet}`)
      .join('\n')

    expect(violations, `Нарушения пагинации списков правой панели:\n${report}`).toEqual([])
  })

  it('allowlist пагинации — только файлы списков, с причиной, без PanelListFooter и без устаревших записей', () => {
    for (const [file, reason] of Object.entries(PAGINATION_ALLOWLIST)) {
      expect(LIST_FILES, `allowlist пагинации: ${file}`).toContain(file)
      expect(reason.trim().length, `причина allowlist пагинации для ${file}`).toBeGreaterThan(10)
      const text = stripComments(readFileSync(join(UI_ROOT, file), 'utf8'))
      // Файл уже пагинирован китовым футером — запись лишняя.
      expect(
        PAGINATION_FOOTER.test(text),
        `allowlist пагинации: ${file} уже импортирует PanelListFooter — запись устарела`,
      ).toBe(false)
      // Файл больше не похож на список карточек — запись устарела.
      expect(
        rendersCardList(text),
        `allowlist пагинации: ${file} не похож на список карточек — запись устарела`,
      ).toBe(true)
    }
  })
})
