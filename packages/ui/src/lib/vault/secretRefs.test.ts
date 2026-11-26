import { describe, it, expect } from 'vitest'
import type { VaultSecretRef } from '@/lib/api/synthApi'
import {
  SECRET_REF_KINDS,
  buildSecretRefLines,
  secretRefLineValue,
} from './secretRefs'

/**
 * PROP-145 «Ссылки из потребителей»: строки «Используется в» карточки секрета.
 *
 * Сервер отдаёт потребителей группами; UI собирает строки-группы с подписью и
 * значением. Проверяется терпимость разбора: старый ответ (только `mcp`),
 * неизвестный вид, подписи в разных полях, свёрнутые сессии.
 */
describe('secretRefs — группировка ссылок потребителей', () => {
  it('пустой список даёт пустой результат (карточка скажет «Ссылок нет»)', () => {
    expect(buildSecretRefLines([])).toEqual([])
  })

  it('старый ответ только с `mcp` читается как одна группа', () => {
    const legacy: VaultSecretRef[] = [
      { kind: 'mcp', name: 'registry-main', scopeId: null, origin: 'local' },
    ]

    expect(buildSecretRefLines(legacy)).toEqual([
      { kind: 'mcp', names: ['registry-main'], count: 1 },
    ])
  })

  it('все группы собираются и идут в каноническом порядке', () => {
    const refs: VaultSecretRef[] = [
      { kind: 'session', name: 'sess-1' },
      { kind: 'proxy', profile: 'corp' },
      { kind: 'webhook', label: 'CI' },
      { kind: 'metrics', name: 'metrics-token' },
      { kind: 'sshKey', name: 'deploy' },
      { kind: 'provider', name: 'openrouter' },
      { kind: 'plugin', name: 'plugin-token' },
      { kind: 'mcp', name: 'registry-main' },
    ]

    const lines = buildSecretRefLines(refs)
    expect(lines.map((line) => line.kind)).toEqual([...SECRET_REF_KINDS])
    // Подпись берётся из поля своей группы: `label` у вебхука, `profile` у прокси.
    expect(secretRefLineValue(lines.find((line) => line.kind === 'webhook')!)).toBe('CI')
    expect(secretRefLineValue(lines.find((line) => line.kind === 'proxy')!)).toBe('corp')
    expect(secretRefLineValue(lines.find((line) => line.kind === 'sshKey')!)).toBe('deploy')
  })

  it('сессии не перечисляются: только количество (заголовки не показываются)', () => {
    const lines = buildSecretRefLines([
      { kind: 'session', id: 's1', name: 'Диалог 1', title: 'Диалог 1' },
      { kind: 'session', id: 's2', name: 'Диалог 2', title: 'Диалог 2' },
      { kind: 'session', id: 's3' },
    ])

    expect(lines).toEqual([{ kind: 'session', names: [], count: 3 }])
    expect(secretRefLineValue(lines[0]!)).toBe('3')
  })

  it('имена внутри группы не дублируются, пустые подписи не рисуются', () => {
    const lines = buildSecretRefLines([
      { kind: 'mcp', name: 'registry-main' },
      { kind: 'mcp', name: 'registry-main' },
      { kind: 'mcp', name: '   ' },
    ])

    expect(lines).toEqual([{ kind: 'mcp', names: ['registry-main'], count: 3 }])
    expect(secretRefLineValue(lines[0]!)).toBe('registry-main')
  })

  it('группа без подписей показывает количество, а не пустую строку', () => {
    const lines = buildSecretRefLines([{ kind: 'provider' }, { kind: 'provider' }])

    expect(lines).toEqual([{ kind: 'provider', names: [], count: 2 }])
    expect(secretRefLineValue(lines[0]!)).toBe('2')
  })

  it('неизвестный вид не роняет разбор — попадает в «Прочее»', () => {
    const lines = buildSecretRefLines([
      // Сервер новее UI: группа, которой UI ещё не знает.
      { kind: 'futureGroup' as never, name: 'something' },
      { kind: 'mcp', name: 'registry-main' },
    ])

    expect(lines.map((line) => line.kind)).toEqual(['mcp', 'other'])
    expect(secretRefLineValue(lines[1]!)).toBe('something')
  })

  it('битые элементы ответа игнорируются', () => {
    const lines = buildSecretRefLines([
      null as unknown as VaultSecretRef,
      { kind: 'mcp' } as VaultSecretRef,
    ] as VaultSecretRef[])

    // Единственная ссылка без подписи: группа честно показывает количество.
    expect(lines).toEqual([{ kind: 'mcp', names: [], count: 1 }])
  })
})
