// Гейт импортов: value-импорт из **корня** `@itphx/synth-shared` в UI запрещён.
//
// Корень пакета реэкспортирует `config/` (там `node:fs`/`node:os`), поэтому
// такой импорт тянет Node-модули в браузерный бандл и роняет приложение ещё до
// первого рендера — страница показывает только фон, а в консоли
// `Module "node:os" has been externalized for browser compatibility`. Именно это
// случилось дважды при добавлении модель-групп (ADR-156).
//
// Безопасные формы: `import type { X } from '@itphx/synth-shared'`,
// `export type { X } from '@itphx/synth-shared'` и значение из subpath
// (`@itphx/synth-shared/types`, `/schemas`, `/i18n`, `/version`).
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const SRC_ROOT = join(process.cwd(), 'src')
const ROOT_SPECIFIER = "'@itphx/synth-shared'"

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      walk(full, out)
      continue
    }
    if (!/\.(ts|tsx)$/.test(entry)) continue
    if (/\.test\.(ts|tsx)$/.test(entry)) continue
    out.push(full)
  }
  return out
}

interface Violation {
  file: string
  line: number
  statement: string
}

/**
 * Найти value-импорты из корня shared.
 *
 * Разбор намеренно простой (регексп по готовым операторам): нужен не парсер, а
 * гейт, который падает при появлении новой строки-нарушителя и подсказывает файл.
 */
function findViolations(file: string, source: string): Violation[] {
  const violations: Violation[] = []
  // Клауза не должна перескакивать через другой `from '…'` — иначе регулярка
  // склеивает соседние импорты и «находит» нарушение в невинном `import React`.
  const statement =
    /(?:^|\n)(import|export)(\s+type)?\s+((?:(?!from\s+')[^;])*?)from\s+'@itphx\/synth-shared'/g
  for (const match of source.matchAll(statement)) {
    const [whole, kind, typeKeyword, clause] = match
    if (typeKeyword) continue // `import type` / `export type` — стирается сборщиком
    const isReExportType = /^\s*type\s*\{/.test(clause)
    if (isReExportType) continue
    const braces = clause.slice(clause.indexOf('{') + 1, clause.lastIndexOf('}'))
    const names = braces
      .split(',')
      .map((n) => n.trim())
      .filter(Boolean)
    const valueNames = names.filter((n) => !/^type\s/.test(n))
    // `import '@itphx/synth-shared'` (side-effect) тоже небезопасен.
    if (valueNames.length === 0 && names.length > 0) continue
    if (valueNames.length === 0 && kind === 'import' && !clause.includes('{')) {
      violations.push({
        file,
        line: source.slice(0, match.index ?? 0).split('\n').length,
        statement: whole.trim().slice(0, 120),
      })
      continue
    }
    if (valueNames.length === 0) continue
    violations.push({
      file,
      line: source.slice(0, match.index ?? 0).split('\n').length,
      statement: whole.trim().slice(0, 120),
    })
  }
  return violations
}

describe('импорты shared в UI: value — только из subpath', () => {
  it('нет value-импортов из корня @itphx/synth-shared', () => {
    const violations: Violation[] = []
    for (const file of walk(SRC_ROOT)) {
      const source = readFileSync(file, 'utf8')
      if (!source.includes(ROOT_SPECIFIER)) continue
      violations.push(...findViolations(file, source))
    }
    const report = violations
      .map((v) => `${relative(process.cwd(), v.file)}:${v.line} — ${v.statement}`)
      .join('\n')
    expect(
      violations,
      report === ''
        ? ''
        : `Value-импорт из корня @itphx/synth-shared тянет config/ (node:fs/node:os) в браузерный бандл.\n`
          + `Перенеси импорт на subpath: @itphx/synth-shared/types (или /schemas, /i18n, /version).\n${report}`,
    ).toEqual([])
  })
})
