/**
 * Короткая подсветка сообщения после перехода к нему: выбор элемента
 * (пузырь → блок хода → контейнер), повторный запуск анимации, тишина при
 * отсутствии цели.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { flashMessage, MESSAGE_FLASH_CLASS } from './messageFlash'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('flashMessage', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('вешает класс на пузырь сообщения', async () => {
    document.body.innerHTML = '<div data-message-id="m1"><div data-bubble=""></div></div>'
    flashMessage(document.body, 'm1')
    await wait(60)
    expect(document.body.querySelector('[data-bubble]')!.classList.contains(MESSAGE_FLASH_CLASS)).toBe(true)
  })

  it('сегмент внутри блока хода — подсвечивается блок', async () => {
    document.body.innerHTML = '<div data-testid="turn-block"><div data-message-id="m2"></div></div>'
    flashMessage(document.body, 'm2')
    await wait(60)
    expect(document.body.querySelector('[data-testid="turn-block"]')!.classList.contains(MESSAGE_FLASH_CLASS)).toBe(true)
  })

  it('нет элемента — тихо, без исключений', async () => {
    document.body.innerHTML = '<div></div>'
    flashMessage(document.body, 'nope')
    await wait(60)
    expect(document.body.querySelector(`.${MESSAGE_FLASH_CLASS}`)).toBeNull()
  })
})
