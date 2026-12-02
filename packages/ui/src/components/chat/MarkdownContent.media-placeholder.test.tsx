/**
 * ADR-115: плейсхолдер вложения в тексте реплики (`[image: photo.png]`).
 *
 * Плейсхолдер из текста **не убирается** (факт вложения не должен «испаряться»
 * в строковых производных), но подсвечивается только когда вложение реально
 * прикреплено: подсказка `mediaPlaceholders` приходит из частей сообщения.
 * Нет части (или байты не отдаются) — плейсхолдер остаётся обычным текстом.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

// persist (zustand) в useUIStore пишет в localStorage — в Node/vitest его нет.
vi.hoisted(() => {
  const data = new Map<string, string>()
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v)
    },
    removeItem: (k: string) => {
      data.delete(k)
    },
    clear: () => {
      data.clear()
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }
})

import { MarkdownContent, MEDIA_PLACEHOLDER_CLASS } from './MarkdownContent'
import type { MediaPlaceholderHint } from './MarkdownContent'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function render(
  content: string,
  mediaPlaceholders?: MediaPlaceholderHint[],
): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<MarkdownContent content={content} mediaPlaceholders={mediaPlaceholders} />)
  })
  return container
}

beforeEach(() => {
  // jsdom не грузит картинки: проверка доступности (`new Image`) не срабатывает,
  // поэтому подсветка остаётся — как у доступного вложения в браузере.
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

describe('MarkdownContent: подсветка плейсхолдера вложения', () => {
  it('прикреплённое изображение — плейсхолдер подсвечен, текст сохранён', async () => {
    const container = await render('смотри [image: photo.png]', [
      { type: 'image', name: 'photo.png' },
    ])

    const span = container.querySelector<HTMLElement>(`.${MEDIA_PLACEHOLDER_CLASS}`)
    expect(span).not.toBeNull()
    expect(span!.textContent).toBe('[image: photo.png]')
    expect(span!.getAttribute('data-media-placeholder')).toBe('image')
    // Из текста плейсхолдер не убирается.
    expect(container.textContent).toContain('[image: photo.png]')
  })

  it('вложения нет — плейсхолдер остаётся обычным текстом', async () => {
    const container = await render('смотри [image: photo.png]')

    expect(container.querySelector(`.${MEDIA_PLACEHOLDER_CLASS}`)).toBeNull()
    expect(container.textContent).toContain('[image: photo.png]')
  })

  it('другое имя вложения — не подсвечивается', async () => {
    const container = await render('смотри [image: photo.png]', [
      { type: 'image', name: 'other.png' },
    ])

    expect(container.querySelector(`.${MEDIA_PLACEHOLDER_CLASS}`)).toBeNull()
  })

  it('плейсхолдер внутри code-блока не трогаем', async () => {
    const container = await render('```\n[image: photo.png]\n```', [
      { type: 'image', name: 'photo.png' },
    ])

    expect(container.querySelector(`.${MEDIA_PLACEHOLDER_CLASS}`)).toBeNull()
    expect(container.textContent).toContain('[image: photo.png]')
  })

  it('несколько вложений — подсвечивается каждое совпавшее', async () => {
    const container = await render('[image: a.png] и [image: b.png]', [
      { type: 'image', name: 'a.png' },
      { type: 'image', name: 'b.png' },
    ])

    const spans = container.querySelectorAll(`.${MEDIA_PLACEHOLDER_CLASS}`)
    expect(spans).toHaveLength(2)
    expect([...spans].map((s) => s.textContent)).toEqual(['[image: a.png]', '[image: b.png]'])
  })
})
