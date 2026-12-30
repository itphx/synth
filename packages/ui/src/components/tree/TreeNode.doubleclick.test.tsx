/**
 * TreeNode — двойной клик по строке.
 *
 * Двойной клик используется деревьями для «открыть вкладку сразу постоянной»
 * (без preview); в режиме переименования/выбора и на вложенных кнопках он не
 * должен срабатывать.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TreeNode } from './TreeNode'
import type { TreeNodeBase } from './types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderNode(props: Partial<TreeNodeBase> = {}): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TreeNode {...({ id: 'node-1', label: 'Node', ...props } as TreeNodeBase)} />
      </I18nProvider>,
    )
  })
  return container
}

async function dblclick(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
  })
}

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  document.body.innerHTML = ''
})

describe('TreeNode — двойной клик', () => {
  it('вызывает onDoubleClick', async () => {
    const onDoubleClick = vi.fn()
    const container = await renderNode({ onDoubleClick })
    const row = container.querySelector('[data-tree-node]')!
    await dblclick(row)
    expect(onDoubleClick).toHaveBeenCalledTimes(1)
  })

  it('не срабатывает в режиме переименования и выбора', async () => {
    const onDoubleClick = vi.fn()
    const renaming = await renderNode({ onDoubleClick, isRenaming: true })
    await dblclick(renaming.querySelector('[data-tree-node]')!)
    const selecting = await renderNode({ onDoubleClick, selectionMode: true })
    await dblclick(selecting.querySelector('[data-tree-node]')!)
    expect(onDoubleClick).not.toHaveBeenCalled()
  })

  it('двойной клик по вложенной кнопке строку не трогает', async () => {
    const onDoubleClick = vi.fn()
    const container = await renderNode({
      onDoubleClick,
      actions: [{ id: 'act', icon: 'add', title: 'Action', alwaysVisible: true, onClick: () => {} }],
    })
    const button = container.querySelector('button')!
    await dblclick(button)
    expect(onDoubleClick).not.toHaveBeenCalled()
  })
})
